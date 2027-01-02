/**
 * Plan quota and per-account subscription/model entitlement reader.
 *
 * When the account holds an OAuth credential in its isolated keychain or token
 * file, reads directly from Google Cloud Code PA (`loadCodeAssist`,
 * `retrieveUserQuotaSummary`, `fetchAvailableModels` on `daily-cloudcode-pa`
 * first) so subscription tiers (`ULTRA` / `PRO` / `FREE`), Pro's independent
 * Argon weekly bucket, and regional/student model differences (`Claude 4.6` vs
 * `Claude 5.5`, `gemini-4-argon-disabled`) are reported verbatim. Falls back to
 * `agy -p /usage --output-format json` when no OAuth token is stored locally
 * (for example against a scripted fake CLI in unit tests).
 * @module dsh-llm-antigravity-acp/quota
 */
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SYSTEM_ACCOUNT_ID } from './accounts.js';
import { AuthRejectedError, inspectCloudCodeAccount, parseTosSuspended, parseVerificationRequired, summarizeClaudeGptLabel, summarizeGeminiLabel, TosSuspendedError, VerificationRequiredError, } from './cloudcode.js';
import { EFFORTS } from './config.js';
import { hasFileSession } from './credential-files.js';
import { cliHomeCredentialDir, slotHasLocalRefreshToken, syncSlotCredentialMirror } from './credential.js';
import { GPT_OSS_CONTEXT_WINDOW, UNLOCKED_CONTEXT_WINDOW, usageCommand } from './preflight.js';
import { classifyCliAuthPromptFromLog, delay, isInteractiveAuthPrompt, isPermanentAuthErrorText, nonInteractiveCliEnv, redactSecrets, Semaphore, } from './util.js';
/** Remaining fraction at or below which an active quota window is treated as exhausted (`<= 0.5%`, displays as `0%`). */
export const QUOTA_EXHAUSTED_FRACTION = 0.005;
/**
 * Whether one window is the weekly (7-day) bucket. Upstream either names the
 * window `weekly` or encodes it in the bucket id (`gemini-weekly`, `3p-7d`), so
 * both fields are matched. A bucket upstream marked disabled is still the
 * weekly bucket; each caller decides what an inactive window means for it.
 * @param bucket - quota window.
 * @returns true when the bucket is the weekly window.
 */
export function isWeeklyBucket(bucket) {
    return /week|7d/i.test(`${bucket.window} ${bucket.id}`);
}
/**
 * Whether one window is the short rolling (5-hour) bucket.
 * @param bucket - quota window.
 * @returns true when the bucket represents the 5-hour rolling cap.
 */
export function isShortBucket(bucket) {
    if (bucket.window === '5h')
        return true;
    return /\b5\s*h\b|five[-_\s]*hour|5\s*小时/i.test(`${bucket.window} ${bucket.id} ${bucket.name}`);
}
/**
 * Whether a quota bucket is actively constraining traffic at `now`.
 * Disabled buckets (e.g. a 5h window paused once the weekly window hits 0%)
 * and buckets whose `resetTime` has already elapsed are inactive.
 * @param bucket - quota window.
 * @param now - current epoch ms.
 * @returns true when the bucket is active.
 */
export function isBucketActive(bucket, now = Date.now()) {
    if (bucket.disabled === true)
        return false;
    if (bucket.resetTime.trim().length > 0) {
        const resetMs = Date.parse(bucket.resetTime);
        if (Number.isFinite(resetMs) && resetMs <= now)
            return false;
    }
    return true;
}
/**
 * Return the active bucket (weekly, 5-hour, or other rolling window) that
 * blocks traffic for `group` at `now` because its remaining fraction is at or
 * below `threshold`. When multiple buckets are blocked, picks the one that
 * stays blocked the longest (preferring weekly on ties).
 * @param group - model quota group.
 * @param now - current epoch ms.
 * @param threshold - remaining fraction ceiling (default {@link QUOTA_EXHAUSTED_FRACTION}).
 * @returns the blocking bucket, or undefined when every active bucket is above `threshold`.
 */
export function blockingExhaustedBucket(group, now = Date.now(), threshold = QUOTA_EXHAUSTED_FRACTION) {
    if (group === undefined)
        return undefined;
    let best;
    for (const bucket of group.buckets) {
        if (!isBucketActive(bucket, now))
            continue;
        if (bucket.remainingFraction > threshold)
            continue;
        const parsedReset = bucket.resetTime.trim().length > 0 ? Date.parse(bucket.resetTime) : Number.NaN;
        const candidate = {
            bucket,
            kind: isWeeklyBucket(bucket) ? 'weekly' : 'short',
            resetMs: Number.isFinite(parsedReset) ? parsedReset : undefined,
        };
        if (best === undefined) {
            best = candidate;
            continue;
        }
        if (candidate.resetMs !== undefined && best.resetMs !== undefined) {
            if (candidate.resetMs > best.resetMs || (candidate.resetMs === best.resetMs && candidate.kind === 'weekly' && best.kind !== 'weekly')) {
                best = candidate;
            }
        }
        else if (candidate.kind === 'weekly' && best.kind !== 'weekly') {
            best = candidate;
        }
        else if (candidate.kind === best.kind && candidate.resetMs !== undefined && best.resetMs === undefined) {
            best = candidate;
        }
    }
    return best;
}
/**
 * Effective remaining fraction of one quota group at `now`: the tightest
 * (minimum) remaining fraction across all active windows (weekly, 5h, etc.).
 * @param group - model quota group.
 * @param now - current epoch ms.
 * @returns clamped fraction in `[0, 1]`, or undefined when no active bucket exists.
 */
export function effectiveRemainingFraction(group, now = Date.now()) {
    if (group === undefined)
        return undefined;
    let min;
    for (const bucket of group.buckets) {
        if (!isBucketActive(bucket, now))
            continue;
        const fraction = Math.max(0, Math.min(1, bucket.remainingFraction));
        if (min === undefined || fraction < min)
            min = fraction;
    }
    return min;
}
const CLI_EFFORT_SUFFIX = /^(.+)-(xhigh|low|medium|high|max)$/;
function stripCliEffortLabel(displayName) {
    return displayName.replace(/\s*\((XHigh|Low|Medium|High|Max)\)\s*$/i, '').trim();
}
function defaultMaxTokensForCliModel(id) {
    const lower = id.toLowerCase();
    if (lower.startsWith('gpt-oss'))
        return GPT_OSS_CONTEXT_WINDOW;
    if (lower.startsWith('claude-') && lower.includes('5-5'))
        return 1_000_000;
    return UNLOCKED_CONTEXT_WINDOW;
}
/**
 * Parse `agy models` tab-separated output (`<id>\t<Display Name>`) into collapsed
 * model families, per-family offered efforts, and default context window ceilings.
 * Keeps standalone fixed variants (e.g. `gpt-oss-120b-medium`) and orchestrators
 * intact while collapsing multi-effort families (`gemini-4-neon-{low,medium,high,xhigh}`).
 * @param stdout - raw stdout of `agy models`.
 * @returns normalized model inventory.
 */
export function parseCliModels(stdout) {
    const entries = [];
    const seenRaw = new Set();
    for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.length === 0)
            continue;
        const tab = line.indexOf('\t');
        if (tab <= 0)
            continue;
        const id = line.slice(0, tab).trim();
        const name = line.slice(tab + 1).trim();
        if (!/^[a-z0-9][a-z0-9._-]*$/i.test(id) || seenRaw.has(id))
            continue;
        seenRaw.add(id);
        entries.push({ id, name: name.length > 0 ? name : id });
    }
    const stemEfforts = new Map();
    for (const entry of entries) {
        const match = CLI_EFFORT_SUFFIX.exec(entry.id);
        if (match === null)
            continue;
        const stem = match[1];
        const effort = match[2];
        const list = stemEfforts.get(stem) ?? [];
        if (!list.includes(effort))
            list.push(effort);
        stemEfforts.set(stem, list);
    }
    const models = [];
    const effortsByModel = {};
    const maxTokensByModel = {};
    const seenFamilies = new Set();
    for (const entry of entries) {
        const match = CLI_EFFORT_SUFFIX.exec(entry.id);
        const stem = match?.[1];
        const variants = stem !== undefined ? stemEfforts.get(stem) : undefined;
        const collapsed = stem !== undefined && variants !== undefined && variants.length >= 2;
        const familyId = collapsed ? stem : entry.id;
        if (seenFamilies.has(familyId))
            continue;
        seenFamilies.add(familyId);
        const displayName = collapsed ? (stripCliEffortLabel(entry.name) || familyId) : entry.name;
        models.push({ id: familyId, name: displayName });
        effortsByModel[familyId] = collapsed ? EFFORTS.filter(e => variants.includes(e)) : [];
        maxTokensByModel[familyId] = defaultMaxTokensForCliModel(familyId);
    }
    return { models, effortsByModel, maxTokensByModel };
}
/**
 * Infer whether Argon shares the Gemini quota pool directly from `agy -p /usage`
 * group descriptions, so pure-CLI quota mode retains accurate Argon entitlement
 * without calling Cloud Code PA directly.
 * @param groups - parsed `/usage` groups.
 * @returns `true` if Gemini's description lists Argon, `false` if Argon has its own group, else `undefined`.
 */
export function inferArgonSharedWithGemini(groups) {
    if (groups.some(g => g.kind === 'argon'))
        return false;
    const gemini = groups.find(g => g.kind === 'gemini');
    if (gemini !== undefined && /\bargon\b/i.test(gemini.description))
        return true;
    return undefined;
}
function normalizeUsageResetTime(raw) {
    const value = String(raw ?? '').trim();
    if (value.length === 0)
        return '';
    const ms = Date.parse(value);
    // `agy -p /usage` serializes unset protobuf Timestamps as Unix epoch zero
    // (`1970-01-01T00:00:00Z`), whereas Cloud Code direct returns `""`. Normalize
    // epoch zero to empty so untouched buckets do not render as "Resets now".
    if (Number.isFinite(ms) && ms <= 0)
        return '';
    return value;
}
function extractUsageError(parsed) {
    const candidates = [
        parsed.command?.data?.error,
        parsed.error,
        parsed.status === 'ERROR' ? parsed.response : undefined,
    ];
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim().length > 0)
            return candidate.trim();
        if (candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)) {
            const message = candidate.message;
            if (typeof message === 'string' && message.trim().length > 0)
                return message.trim();
        }
    }
    return undefined;
}
function usageRequiresLogin(stdout, stderr) {
    let error;
    if (stdout.trim()) {
        try {
            const parsed = JSON.parse(stdout);
            error = extractUsageError(parsed);
        }
        catch {
            // Non-JSON stdout (e.g. plain error line); fall through to text check.
        }
    }
    return /^(?:error:\s*)?(?:please sign in to view account usage|(?:you are |account is )?not (?:signed|logged) in|authentication required)\b/im.test((error ?? stderr ?? stdout).trim());
}
/**
 * Parse `agy usage --json` or `agy -p /usage --output-format json` output.
 * @param stdout - command stdout.
 * @returns the quota groups.
 */
export function parseUsage(stdout) {
    const parsed = JSON.parse(stdout);
    const explicitError = extractUsageError(parsed);
    if (explicitError !== undefined)
        throw new Error(`agy /usage failed: ${explicitError}`);
    const groups = parsed.command?.data?.groups !== undefined ? parsed.command.data.groups : parsed.groups;
    if (groups === null && parsed.status === 'SUCCESS' && parsed.command?.name === 'usage')
        return [];
    if (!Array.isArray(groups)) {
        const response = typeof parsed.response === 'string' && parsed.response.trim().length > 0 && parsed.status !== 'SUCCESS'
            ? parsed.response.trim()
            : undefined;
        throw new Error(response !== undefined ? `agy /usage failed: ${response}` : 'agy /usage returned no quota groups');
    }
    return groups.map((raw) => {
        const group = raw;
        const name = String(group.name ?? '');
        const lower = name.toLowerCase();
        const kind = lower.includes('argon')
            ? 'argon'
            : (/claude|gpt|oss|3p|third[-_\s]*party/.test(lower) ? 'claude' : 'gemini');
        const rawBuckets = (Array.isArray(group.buckets) ? group.buckets : []).map((b) => {
            const bucket = b;
            return {
                id: String(bucket.id ?? ''),
                name: String(bucket.name ?? ''),
                window: String(bucket.window ?? ''),
                remainingFraction: typeof bucket.remaining_fraction === 'number' ? bucket.remaining_fraction : 0,
                resetTime: normalizeUsageResetTime(bucket.reset_time),
                ...(bucket.disabled === true ? { disabled: true } : {}),
            };
        });
        const weeklyExhausted = rawBuckets.some(b => isWeeklyBucket(b) && b.remainingFraction <= 0.005 && !b.disabled);
        const buckets = weeklyExhausted
            ? rawBuckets.map(b => (/5h|hour/i.test(`${b.window} ${b.id}`) ? { ...b, disabled: true } : b))
            : rawBuckets;
        return {
            kind,
            name,
            description: String(group.description ?? ''),
            buckets,
        };
    });
}
function normalizeCliQuotaGroups(groups, models, argonSharedWithGemini) {
    if (models === undefined || models.length === 0)
        return [...groups];
    const hasClaudeOrGpt = models.some((m) => {
        const lower = m.id.toLowerCase();
        return lower.startsWith('claude') || lower.startsWith('gpt');
    });
    const out = [];
    for (const group of groups) {
        if (group.kind === 'claude') {
            if (!hasClaudeOrGpt)
                continue;
            out.push({ ...group, name: summarizeClaudeGptLabel(models) });
            continue;
        }
        if (group.kind === 'gemini') {
            out.push({ ...group, name: summarizeGeminiLabel(models, argonSharedWithGemini === true) });
            continue;
        }
        if (group.kind === 'argon') {
            out.push({ ...group, name: 'Gemini 4 Argon' });
            continue;
        }
        out.push({ ...group });
    }
    return out;
}
/**
 * Pick the quota group that serves one model family.
 * Checks dedicated Argon groups first (`gemini-4-argon` on Pro), then falls
 * back to Gemini (shared pool on Ultra) or Claude/GPT.
 * @param groups - quota groups.
 * @param model - model family id.
 * @returns the matching group.
 */
export function groupForModel(groups, model) {
    const lower = model.toLowerCase();
    if (lower.includes('argon')) {
        const argonGroup = groups.find(g => g.kind === 'argon' || (/\bargon\b/i.test(g.name) && g.kind !== 'gemini'));
        if (argonGroup !== undefined)
            return argonGroup;
        return groups.find(g => g.kind === 'gemini' || (/gemini/i.test(g.name) && !/claude|gpt|oss|3p|third[-_\s]*party/i.test(g.name)));
    }
    const gemini = lower.includes('gemini');
    if (gemini) {
        return groups.find(g => g.kind === 'gemini' || (/gemini/i.test(g.name) && g.kind !== 'argon'));
    }
    return groups.find(g => g.kind === 'claude' || /claude|gpt|oss|3p|third[-_\s]*party/i.test(g.name));
}
/**
 * Quota family that governs one model id.
 * Argon keeps its own bucket on Pro, so it is not folded into `gemini` here.
 * @param model - model id.
 * @returns the family.
 */
export function quotaFamilyFor(model) {
    if (/argon/i.test(model))
        return 'argon';
    if (/claude|gpt|oss/i.test(model))
        return 'claude';
    return 'gemini';
}
/** Kind of one group, deriving it from the name when upstream omitted it. */
export function groupKindOf(group) {
    return group.kind ?? (/argon/i.test(group.name) ? 'argon' : (/claude|gpt|oss|3p|third[-_\s]*party/i.test(group.name) ? 'claude' : 'gemini'));
}
/**
 * Whether this account positively cannot serve Argon. Only evidence counts, so
 * a snapshot that reports no entitlements at all keeps the historic behaviour
 * of trusting the group list; a plan that lists its models, disables Argon by
 * name, or is a Pro/Free plan never borrows the Gemini pool for it.
 * @param snapshot - account snapshot.
 * @param model - requested model id.
 * @returns true when Argon is known to be unavailable.
 */
function argonUnavailable(snapshot, model) {
    if ((snapshot.disabledModels ?? []).some(entry => entry === model || /argon/i.test(entry)))
        return true;
    const entitled = snapshot.availableModels;
    if (Array.isArray(entitled) && entitled.length > 0) {
        return !entitled.some(entry => entry.id === model || /argon/i.test(entry.id));
    }
    const tier = snapshot.subscriptionTier;
    return tier === 'PRO' || tier === 'FREE';
}
/**
 * Resolve the windows that govern one model on one account.
 *
 * The families do not fall back into each other: a missing Argon bucket on a
 * Pro plan is reported as `model-not-entitled` instead of borrowing the Gemini
 * pool, which is what made an untouched Pro plan read as 100% Argon capacity.
 * Ultra shares one pool between Argon and Gemini, and upstream flags that with
 * `argonSharedWithGemini`, so only that case reuses the Gemini windows.
 * @param snapshot - account snapshot.
 * @param model - requested model id.
 * @returns the focus, including the group when the account may spend the model.
 */
export function resolveModelQuota(snapshot, model) {
    const groups = Array.isArray(snapshot.groups) ? snapshot.groups : [];
    const family = quotaFamilyFor(model);
    const pick = (kind) => groups.find(group => groupKindOf(group) === kind);
    if (family === 'argon') {
        const argon = pick('argon');
        if (argon !== undefined)
            return { model, family, entitled: true, group: argon };
        const gemini = pick('gemini');
        const shared = snapshot.argonSharedWithGemini === true || snapshot.subscriptionTier === 'ULTRA' || snapshot.subscriptionTier === 'ENTERPRISE';
        if (gemini !== undefined && (shared || !argonUnavailable(snapshot, model))) {
            return { model, family, entitled: true, group: gemini };
        }
        return {
            model,
            family,
            entitled: false,
            reason: argonUnavailable(snapshot, model) ? 'model-not-entitled' : 'no-groups',
        };
    }
    if (family === 'claude') {
        const claude = pick('claude');
        return claude !== undefined
            ? { model, family, entitled: true, group: claude }
            : { model, family, entitled: false, reason: 'no-groups' };
    }
    const gemini = pick('gemini') ?? (snapshot.argonSharedWithGemini === true || snapshot.subscriptionTier === 'ULTRA' || snapshot.subscriptionTier === 'ENTERPRISE' ? pick('argon') : undefined);
    return gemini !== undefined
        ? { model, family, entitled: true, group: gemini }
        : { model, family, entitled: false, reason: 'no-groups' };
}
/** Cooldown applied to non-force retries after a transient Cloud Code error. */
const TRANSIENT_ERROR_BACKOFF_MS = 60_000;
/** Maximum exponential backoff cap for repeated transient errors. */
const MAX_TRANSIENT_BACKOFF_MS = 5 * 60_000;
/** Longer cooldown applied to non-force retries after an auth / 403 account block. */
const AUTH_ERROR_BACKOFF_MS = 5 * 60_000;
/** Interval before re-running `agy models` on routine CLI quota refreshes. */
const DEFAULT_MODELS_TTL_MS = 30 * 60_000;
/** Maximum age of persisted disk quota snapshots kept for instant cold-boot display. */
const MAX_PERSISTED_CACHE_AGE_MS = 24 * 60 * 60_000;
/** Window within which an in-flight live fetch is coalesced even for `force: true` callers. */
const INFLIGHT_COALESCE_WINDOW_MS = 3_000;
/** Default maximum concurrent CLI quota probes across all accounts. */
const DEFAULT_MAX_CLI_CONCURRENCY = 2;
/** Default backoff before retrying once when `agy -p /usage` hits a transient OAuth refresh timeout/EOF. */
const DEFAULT_TRANSIENT_AUTH_RETRY_DELAY_MS = 1_500;
/** Minimum elapsed runtime matching `agy`'s hard-coded 10s `keyringAuth` timeout. */
const KEYRING_TIMEOUT_ELAPSED_MS = 9_000;
/** Read the recent tail of `agy`'s `cli.log` written during the current invocation, if present. */
function readRecentCliLogTail(layout, sinceMs) {
    if (layout === undefined)
        return '';
    const logPath = join(cliHomeCredentialDir(layout.homeDir), 'cli.log');
    try {
        const st = statSync(logPath);
        if (!st.isFile() || st.size <= 0 || st.mtimeMs < sinceMs - 2_000)
            return '';
        const maxBytes = 8_192;
        const len = Math.min(st.size, maxBytes);
        const offset = Math.max(0, st.size - len);
        const buf = Buffer.alloc(len);
        const fd = openSync(logPath, 'r');
        try {
            const n = readSync(fd, buf, 0, len, offset);
            return buf.subarray(0, n).toString('utf8');
        }
        finally {
            closeSync(fd);
        }
    }
    catch {
        return '';
    }
}
const DANGEROUS_CACHE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/**
 * Cached quota reader. Every account keeps its own cache entry, error-backoff
 * window, and in-flight request so one account's windows and entitlements never
 * bleed into another and repeated non-force polls never storm upstream after an error.
 */
export class QuotaReader {
    binary;
    run;
    ttlMs;
    transport;
    errorBackoffMs;
    authErrorBackoffMs;
    cached = new Map();
    modelsFetchedAt = new Map();
    errorBackoff = new Map();
    inflight = new Map();
    unhealthyHosts = new Map();
    accountGenerations = new Map();
    globalGeneration = 0;
    cliSemaphore;
    cacheFile;
    modelsTtlMs;
    transientAuthRetryDelayMs;
    version;
    platform;
    /**
     * @param binary - returns the agy executable for CLI fallback.
     * @param run - helper command runner.
     * @param ttlMs - cache lifetime.
     * @param transport - optional Cloud Code HTTP transport override for tests.
     * @param errorBackoffMs - transient error backoff for non-force reads (default 60s).
     * @param authErrorBackoffMs - auth/403 error backoff for non-force reads (default 5m).
     * @param options - optional persistent disk cache path and CLI concurrency limits.
     */
    constructor(binary, run, ttlMs, transport, errorBackoffMs = TRANSIENT_ERROR_BACKOFF_MS, authErrorBackoffMs = AUTH_ERROR_BACKOFF_MS, options = {}) {
        this.binary = binary;
        this.run = run;
        this.ttlMs = ttlMs;
        this.transport = transport;
        this.errorBackoffMs = errorBackoffMs;
        this.authErrorBackoffMs = authErrorBackoffMs;
        this.cacheFile = options.cacheFile;
        this.modelsTtlMs = Math.max(0, options.modelsTtlMs ?? DEFAULT_MODELS_TTL_MS);
        this.transientAuthRetryDelayMs = Math.max(0, options.transientAuthRetryDelayMs ?? DEFAULT_TRANSIENT_AUTH_RETRY_DELAY_MS);
        this.version = options.version;
        this.platform = options.platform ?? process.platform;
        this.cliSemaphore = new Semaphore(Math.max(1, options.maxCliConcurrency ?? DEFAULT_MAX_CLI_CONCURRENCY));
        this.loadDiskCache();
    }
    loadDiskCache() {
        if (this.cacheFile === undefined || !existsSync(this.cacheFile))
            return;
        try {
            const raw = readFileSync(this.cacheFile, 'utf8');
            const parsed = JSON.parse(raw);
            if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
                return;
            const now = Date.now();
            for (const [accountId, value] of Object.entries(parsed)) {
                if (DANGEROUS_CACHE_KEYS.has(accountId))
                    continue;
                if (value === null || typeof value !== 'object' || Array.isArray(value))
                    continue;
                const entry = value;
                if (typeof entry.at !== 'number' || !Number.isFinite(entry.at))
                    continue;
                if (now - entry.at > MAX_PERSISTED_CACHE_AGE_MS)
                    continue;
                const snap = entry.snapshot;
                if (snap === undefined || snap === null || typeof snap !== 'object' || Array.isArray(snap) || snap.status !== 'ok')
                    continue;
                if (!Array.isArray(snap.groups))
                    continue;
                const groups = [];
                for (const rawGroup of snap.groups) {
                    if (rawGroup === null || typeof rawGroup !== 'object' || Array.isArray(rawGroup))
                        continue;
                    const g = rawGroup;
                    if (typeof g['name'] !== 'string' || !Array.isArray(g['buckets']))
                        continue;
                    const buckets = [];
                    for (const rawBucket of g['buckets']) {
                        if (rawBucket === null || typeof rawBucket !== 'object' || Array.isArray(rawBucket))
                            continue;
                        const b = rawBucket;
                        if (typeof b['id'] !== 'string'
                            || typeof b['name'] !== 'string'
                            || typeof b['window'] !== 'string'
                            || typeof b['remainingFraction'] !== 'number'
                            || !Number.isFinite(b['remainingFraction'])
                            || typeof b['resetTime'] !== 'string')
                            continue;
                        buckets.push({
                            id: b['id'],
                            name: b['name'],
                            window: b['window'],
                            remainingFraction: b['remainingFraction'],
                            resetTime: b['resetTime'],
                            ...(b['disabled'] === true ? { disabled: true } : {}),
                        });
                    }
                    const kind = g['kind'] === 'gemini' || g['kind'] === 'argon' || g['kind'] === 'claude' ? g['kind'] : undefined;
                    groups.push({
                        ...(kind !== undefined ? { kind } : {}),
                        name: g['name'],
                        description: typeof g['description'] === 'string' ? g['description'] : '',
                        buckets,
                    });
                }
                const safeRawModels = Array.isArray(snap.rawModelIds)
                    ? snap.rawModelIds.filter((id) => typeof id === 'string' && id.trim().length > 0)
                    : undefined;
                const safeDisabled = Array.isArray(snap.disabledModels)
                    ? snap.disabledModels.filter((id) => typeof id === 'string' && id.trim().length > 0)
                    : undefined;
                const { projectId: rawProjectId, consumerTrack: rawConsumerTrack, rawModelIds: _rawModelIds, disabledModels: _disabledModels, ...baseSnap } = snap;
                const sanitized = {
                    ...baseSnap,
                    groups,
                    ...(typeof rawProjectId === 'string' && rawProjectId.trim().length > 0 ? { projectId: rawProjectId.trim() } : {}),
                    ...(typeof rawConsumerTrack === 'boolean' ? { consumerTrack: rawConsumerTrack } : {}),
                    ...(safeRawModels !== undefined ? { rawModelIds: safeRawModels } : {}),
                    ...(safeDisabled !== undefined ? { disabledModels: safeDisabled } : {}),
                };
                this.cached.set(accountId, { snapshot: sanitized, at: entry.at });
                if (typeof entry.modelsFetchedAt === 'number' && Number.isFinite(entry.modelsFetchedAt)) {
                    this.modelsFetchedAt.set(accountId, entry.modelsFetchedAt);
                }
            }
        }
        catch {
            // Corrupt or unreadable cache file: ignore and rebuild cleanly.
        }
    }
    saveDiskCache() {
        if (this.cacheFile === undefined)
            return;
        const payload = {};
        const now = Date.now();
        for (const [accountId, entry] of this.cached.entries()) {
            if (entry.snapshot.status !== 'ok')
                continue;
            if (now - entry.at > MAX_PERSISTED_CACHE_AGE_MS)
                continue;
            const modelsAt = this.modelsFetchedAt.get(accountId);
            payload[accountId] = {
                snapshot: entry.snapshot,
                at: entry.at,
                ...(modelsAt !== undefined ? { modelsFetchedAt: modelsAt } : {}),
            };
        }
        const tmp = `${this.cacheFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
        try {
            mkdirSync(dirname(this.cacheFile), { recursive: true });
            writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
            renameSync(tmp, this.cacheFile);
        }
        catch {
            try {
                unlinkSync(tmp);
            }
            catch { /* best-effort cleanup */ }
        }
    }
    /**
     * Return the cached snapshot of one account without triggering I/O.
     * @param accountId - account key.
     * @returns cached snapshot, if any.
     */
    peekFor(accountId) {
        return this.cached.get(accountId)?.snapshot;
    }
    /**
     * Whether the cached snapshot of one account is still within its fresh TTL.
     * @param accountId - account key.
     * @returns true when a fresh cached snapshot exists.
     */
    isFresh(accountId) {
        const hit = this.cached.get(accountId);
        return hit !== undefined && Date.now() - hit.at < this.ttlMs;
    }
    /**
     * Milliseconds elapsed since the cached snapshot of one account was recorded.
     * @param accountId - account key.
     * @param now - clock injection for tests.
     * @returns age in ms, or undefined when no cached snapshot exists.
     */
    ageMsFor(accountId, now = Date.now()) {
        const hit = this.cached.get(accountId);
        if (hit === undefined)
            return undefined;
        return Math.max(0, now - hit.at);
    }
    /**
     * Read the quota and entitlement snapshot of one account.
     * @param accountId - account the snapshot belongs to.
     * @param env - environment that selects that account's credential store.
     * @param force - bypass the cache and error backoff.
     * @param layout - optional account layout enabling direct Cloud Code inspection.
     * @param credentialOptions - optional Windows credential routing options.
     * @param refreshModels - when true, also refresh the CLI `agy models` list even if recently cached.
     * @returns the snapshot; failures resolve as `status: 'error'`.
     */
    async readFor(accountId, env, force = false, layout, credentialOptions, refreshModels = false) {
        const now = Date.now();
        const hit = this.cached.get(accountId);
        if (!force && hit !== undefined && now - hit.at < this.ttlMs)
            return hit.snapshot;
        const backedOff = this.errorBackoff.get(accountId);
        if (!force && backedOff !== undefined) {
            if (now < backedOff.until)
                return backedOff.snapshot;
            this.errorBackoff.delete(accountId);
        }
        const running = this.inflight.get(accountId);
        if (running !== undefined && (!force || now - running.startedAt < INFLIGHT_COALESCE_WINDOW_MS)) {
            return running.promise;
        }
        const startedAt = now;
        const pending = this.fetch(accountId, env, layout, credentialOptions, force, refreshModels).finally(() => {
            if (this.inflight.get(accountId)?.promise === pending)
                this.inflight.delete(accountId);
        });
        this.inflight.set(accountId, { promise: pending, startedAt });
        return pending;
    }
    /**
     * Read the quota snapshot of the implicit account that uses this machine's login.
     * @param force - bypass the cache.
     * @returns the snapshot.
     */
    read(force = false) {
        return this.readFor(SYSTEM_ACCOUNT_ID, {}, force);
    }
    /** Forget every cached snapshot and error backoff, for example after the account list changed. */
    clear() {
        this.globalGeneration += 1;
        this.accountGenerations.clear();
        this.inflight.clear();
        this.cached.clear();
        this.modelsFetchedAt.clear();
        this.errorBackoff.clear();
        this.unhealthyHosts.clear();
        this.saveDiskCache();
    }
    /** Forget the cached snapshot and error backoff of one account. */
    clearAccount(accountId) {
        this.accountGenerations.set(accountId, (this.accountGenerations.get(accountId) ?? 0) + 1);
        this.inflight.delete(accountId);
        this.cached.delete(accountId);
        this.modelsFetchedAt.delete(accountId);
        this.errorBackoff.delete(accountId);
        this.saveDiskCache();
    }
    /**
     * Merge authoritative subscription tier metadata (for example observed from
     * ACP `session/new` / `session/load` `_meta.antigravity.tier`) into an
     * existing cached snapshot so CLI-only quota snapshots immediately carry the
     * plan tier across refreshes and cold restarts.
     * @param accountId - account key.
     * @param subscriptionTier - normalized subscription tier.
     * @param subscriptionName - optional human-readable plan name.
     */
    updateSubscription(accountId, subscriptionTier, subscriptionName) {
        const entry = this.cached.get(accountId);
        if (entry === undefined || entry.snapshot.status !== 'ok')
            return;
        const nextName = subscriptionName ?? entry.snapshot.subscriptionName;
        if (entry.snapshot.subscriptionTier === subscriptionTier && entry.snapshot.subscriptionName === nextName)
            return;
        this.cached.set(accountId, {
            ...entry,
            snapshot: {
                ...entry.snapshot,
                subscriptionTier,
                ...(nextName !== undefined ? { subscriptionName: nextName } : {}),
            },
        });
        this.saveDiskCache();
    }
    isGenerationCurrent(accountId, globalGen, accountGen) {
        return this.globalGeneration === globalGen && (this.accountGenerations.get(accountId) ?? 0) === accountGen;
    }
    recordError(accountId, snapshot, isAuthFailure, globalGen, accountGen) {
        if (globalGen !== undefined && accountGen !== undefined && !this.isGenerationCurrent(accountId, globalGen, accountGen)) {
            return snapshot;
        }
        const prevStrikes = this.errorBackoff.get(accountId)?.strikes ?? 0;
        const strikes = Math.min(prevStrikes + 1, 4);
        const base = isAuthFailure ? this.authErrorBackoffMs : this.errorBackoffMs;
        const duration = isAuthFailure
            ? base
            : Math.min(MAX_TRANSIENT_BACKOFF_MS, base * (2 ** Math.max(0, strikes - 1)));
        if (duration > 0) {
            this.errorBackoff.set(accountId, { snapshot, until: Date.now() + duration, strikes });
        }
        return snapshot;
    }
    async fetch(accountId, env, layout, credentialOptions, _force = false, refreshModels = false) {
        const globalGen = this.globalGeneration;
        const accountGen = this.accountGenerations.get(accountId) ?? 0;
        const cliOnly = credentialOptions?.cliOnlyQuota === true;
        const allowCliFallback = credentialOptions?.allowCliFallback !== false;
        if (!cliOnly && layout !== undefined) {
            try {
                const inspected = await inspectCloudCodeAccount({
                    layout,
                    env,
                    runCommand: this.run,
                    unhealthyHosts: this.unhealthyHosts,
                    ...(this.transport !== undefined ? { transport: this.transport } : {}),
                    ...(credentialOptions !== undefined ? { credentialOptions } : {}),
                });
                if (inspected !== undefined) {
                    const snapshot = {
                        status: 'ok',
                        updatedAt: new Date().toISOString(),
                        groups: inspected.groups,
                        ...(inspected.subscriptionTier !== undefined ? { subscriptionTier: inspected.subscriptionTier } : {}),
                        ...(inspected.subscriptionName !== undefined ? { subscriptionName: inspected.subscriptionName } : {}),
                        availableModels: inspected.models,
                        effortsByModel: inspected.effortsByModel,
                        maxTokensByModel: inspected.maxTokensByModel,
                        disabledModels: inspected.disabledModels,
                        argonSharedWithGemini: inspected.argonSharedWithGemini,
                        ...(inspected.projectId !== undefined ? { projectId: inspected.projectId } : {}),
                        ...(inspected.consumerTrack !== undefined ? { consumerTrack: inspected.consumerTrack } : {}),
                        ...(inspected.rawModelIds !== undefined ? { rawModelIds: inspected.rawModelIds } : {}),
                    };
                    if (this.isGenerationCurrent(accountId, globalGen, accountGen)) {
                        this.errorBackoff.delete(accountId);
                        const now = Date.now();
                        this.cached.set(accountId, { snapshot, at: now });
                        if (inspected.models.length > 0)
                            this.modelsFetchedAt.set(accountId, now);
                        this.saveDiskCache();
                    }
                    return snapshot;
                }
                if (!allowCliFallback) {
                    return this.recordError(accountId, {
                        status: 'error',
                        updatedAt: new Date().toISOString(),
                        groups: [],
                        error: 'No saved credential found for this backup account.',
                    }, true, globalGen, accountGen);
                }
            }
            catch (cloudError) {
                if (cloudError instanceof VerificationRequiredError) {
                    return this.recordError(accountId, {
                        status: 'error',
                        updatedAt: new Date().toISOString(),
                        groups: this.cached.get(accountId)?.snapshot.groups ?? [],
                        error: cloudError.message,
                        verificationRequired: true,
                        ...(cloudError.verificationUrl !== undefined ? { verificationUrl: cloudError.verificationUrl } : {}),
                    }, true, globalGen, accountGen);
                }
                if (cloudError instanceof TosSuspendedError) {
                    return this.recordError(accountId, {
                        status: 'error',
                        updatedAt: new Date().toISOString(),
                        groups: this.cached.get(accountId)?.snapshot.groups ?? [],
                        error: cloudError.message,
                        tosSuspended: true,
                        tosAppealUrl: cloudError.appealUrl,
                    }, true, globalGen, accountGen);
                }
                if (cloudError instanceof AuthRejectedError) {
                    return this.recordError(accountId, {
                        status: 'error',
                        updatedAt: new Date().toISOString(),
                        groups: this.cached.get(accountId)?.snapshot.groups ?? [],
                        error: redactSecrets(cloudError.message),
                    }, true, globalGen, accountGen);
                }
                const message = redactSecrets(cloudError instanceof Error ? cloudError.message : String(cloudError));
                const isAuth = isPermanentAuthErrorText(message) || /HTTP 403|forbidden/i.test(message);
                return this.recordError(accountId, {
                    status: 'error',
                    updatedAt: new Date().toISOString(),
                    groups: this.cached.get(accountId)?.snapshot.groups ?? [],
                    error: message,
                }, isAuth, globalGen, accountGen);
            }
        }
        const binary = this.binary();
        if (binary === undefined)
            return { status: 'error', updatedAt: new Date().toISOString(), groups: [], error: 'agy binary not resolved yet' };
        if (layout !== undefined)
            syncSlotCredentialMirror(layout);
        const hasLocalRefresh = layout !== undefined && slotHasLocalRefreshToken(layout);
        const previous = this.cached.get(accountId)?.snapshot;
        const lastModelsAt = this.modelsFetchedAt.get(accountId) ?? 0;
        const hasCachedModels = previous?.availableModels !== undefined && previous.availableModels.length > 0;
        const shouldFetchModels = cliOnly && (refreshModels
            || !hasCachedModels
            || (Date.now() - lastModelsAt >= this.modelsTtlMs));
        const usageArgv = usageCommand(binary, this.version?.());
        const isDedicatedUsage = usageArgv[1] === 'usage';
        // `agy >= 1.5.22` dedicated `usage --json` is already non-interactive and
        // exits cleanly without opening a browser. On the Windows `system: true`
        // slot, injecting `SSH_CONNECTION` would force `agy` off Windows Credential
        // Manager onto a potentially stale `~/.gemini/antigravity-cli` token file;
        // keep WinCred active for the system slot while preserving file-backed
        // isolation on all non-system slots and legacy `-p /usage` calls.
        const preserveWinCred = isDedicatedUsage
            && layout?.system === true
            && this.platform === 'win32'
            && !hasFileSession(layout.homeDir, env);
        const probeEnv = preserveWinCred
            ? {
                ...env,
                ...(env.AGY_CLI_DISABLE_AUTO_UPDATE === undefined ? { AGY_CLI_DISABLE_AUTO_UPDATE: '1' } : {}),
            }
            : nonInteractiveCliEnv(env);
        const release = await this.cliSemaphore.acquire();
        try {
            // Run `usage` first and `models` sequentially afterwards so two `agy`
            // processes never race to refresh/write the same OAuth credential file,
            // and error paths (ToS/auth/offline) skip the extra `models` spawn.
            // `agy`'s `keyringAuth` has a hard 10s timeout with zero retries and falls
            // through to an interactive login prompt (or sign-in error) on transient
            // network EOF/TLS spikes; detect those via `cli.log` and retry once
            // instead of falsely branding the account as permanently expired.
            let result = { code: null, stdout: '', stderr: '' };
            let runStartedAt = Date.now();
            let elapsedMs = 0;
            for (let attempt = 0; attempt < 2; attempt += 1) {
                runStartedAt = Date.now();
                result = await this.run(usageArgv, 45_000, probeEnv);
                elapsedMs = Date.now() - runStartedAt;
                if (result.code === 0)
                    break;
                const attemptErr = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join('\n');
                const looksAuthPrompt = isInteractiveAuthPrompt(attemptErr)
                    || (isDedicatedUsage && usageRequiresLogin(result.stdout, result.stderr));
                if (!looksAuthPrompt)
                    break;
                const logCause = classifyCliAuthPromptFromLog(readRecentCliLogTail(layout, runStartedAt));
                if (logCause === 'invalid_grant')
                    break;
                if (attempt === 0 && (logCause === 'transient_network' || hasLocalRefresh)) {
                    if (this.transientAuthRetryDelayMs > 0)
                        await delay(this.transientAuthRetryDelayMs);
                    continue;
                }
                break;
            }
            const combinedErrorText = () => {
                const parts = [];
                if (result.stderr.trim().length > 0)
                    parts.push(result.stderr.trim());
                if (result.stdout.trim().length > 0)
                    parts.push(result.stdout.trim());
                return parts.join('\n');
            };
            if (result.code !== 0) {
                const rawErr = combinedErrorText() || `agy /usage exited with code ${String(result.code)}`;
                if (isInteractiveAuthPrompt(rawErr) || (isDedicatedUsage && usageRequiresLogin(result.stdout, result.stderr))) {
                    const logCause = classifyCliAuthPromptFromLog(readRecentCliLogTail(layout, runStartedAt));
                    const isTransientRefresh = logCause === 'transient_network'
                        || (logCause !== 'invalid_grant' && hasLocalRefresh && elapsedMs >= KEYRING_TIMEOUT_ELAPSED_MS);
                    if (isTransientRefresh) {
                        return this.recordError(accountId, {
                            status: 'error',
                            updatedAt: new Date().toISOString(),
                            groups: previous?.groups ?? [],
                            error: 'OAuth 令牌刷新因网络超时或代理波动暂时失败（凭据未失效，稍后自动重试）。',
                        }, false, globalGen, accountGen);
                    }
                    return this.recordError(accountId, {
                        status: 'error',
                        updatedAt: new Date().toISOString(),
                        groups: previous?.groups ?? [],
                        error: 'Authentication required: 该账号登录凭据已失效或尚未登录，请在设置中重新登录或导入凭据。',
                    }, true, globalGen, accountGen);
                }
                const safeErr = redactSecrets(rawErr);
                const tos = parseTosSuspended(safeErr);
                if (tos !== undefined) {
                    return this.recordError(accountId, {
                        status: 'error',
                        updatedAt: new Date().toISOString(),
                        groups: previous?.groups ?? [],
                        error: tos.message,
                        tosSuspended: true,
                        tosAppealUrl: tos.appealUrl,
                    }, true, globalGen, accountGen);
                }
                const verify = parseVerificationRequired(safeErr);
                if (verify !== undefined) {
                    return this.recordError(accountId, {
                        status: 'error',
                        updatedAt: new Date().toISOString(),
                        groups: previous?.groups ?? [],
                        error: verify.message,
                        verificationRequired: true,
                        ...(verify.verificationUrl !== undefined ? { verificationUrl: verify.verificationUrl } : {}),
                    }, true, globalGen, accountGen);
                }
                const isAuth = isPermanentAuthErrorText(safeErr);
                return this.recordError(accountId, {
                    status: 'error',
                    updatedAt: new Date().toISOString(),
                    groups: previous?.groups ?? [],
                    error: safeErr.slice(0, 400),
                }, isAuth, globalGen, accountGen);
            }
            // Mirror freshly refreshed 1h access_token back into `<appDir>` so `agy acp` reuses it directly.
            if (layout !== undefined)
                syncSlotCredentialMirror(layout);
            const rawGroups = parseUsage(result.stdout);
            const modelsResult = shouldFetchModels
                ? await this.run([binary, 'models'], 30_000, probeEnv).catch(() => undefined)
                : undefined;
            const parsedModels = modelsResult !== undefined && modelsResult.code === 0
                ? parseCliModels(modelsResult.stdout)
                : undefined;
            const hasCliModels = parsedModels !== undefined && parsedModels.models.length > 0;
            const effectiveModels = hasCliModels ? parsedModels.models : previous?.availableModels;
            const argonShared = inferArgonSharedWithGemini(rawGroups) ?? previous?.argonSharedWithGemini;
            const groups = cliOnly ? normalizeCliQuotaGroups(rawGroups, effectiveModels, argonShared) : rawGroups;
            const snapshot = {
                status: 'ok',
                updatedAt: new Date().toISOString(),
                groups,
                ...(previous?.subscriptionTier !== undefined ? { subscriptionTier: previous.subscriptionTier } : {}),
                ...(previous?.subscriptionName !== undefined ? { subscriptionName: previous.subscriptionName } : {}),
                ...(hasCliModels
                    ? {
                        availableModels: parsedModels.models,
                        effortsByModel: parsedModels.effortsByModel,
                        maxTokensByModel: parsedModels.maxTokensByModel,
                        disabledModels: [],
                    }
                    : {
                        ...(previous?.availableModels !== undefined ? { availableModels: previous.availableModels } : {}),
                        ...(previous?.effortsByModel !== undefined ? { effortsByModel: previous.effortsByModel } : {}),
                        ...(previous?.maxTokensByModel !== undefined ? { maxTokensByModel: previous.maxTokensByModel } : {}),
                        ...(previous?.disabledModels !== undefined ? { disabledModels: previous.disabledModels } : {}),
                    }),
                ...(argonShared !== undefined ? { argonSharedWithGemini: argonShared } : {}),
            };
            const now = Date.now();
            if (this.isGenerationCurrent(accountId, globalGen, accountGen)) {
                this.errorBackoff.delete(accountId);
                this.cached.set(accountId, { snapshot, at: now });
                if (hasCliModels)
                    this.modelsFetchedAt.set(accountId, now);
                this.saveDiskCache();
            }
            return snapshot;
        }
        catch (error) {
            const message = redactSecrets(error instanceof Error ? error.message : String(error));
            const tos = parseTosSuspended(message);
            if (tos !== undefined) {
                return this.recordError(accountId, {
                    status: 'error',
                    updatedAt: new Date().toISOString(),
                    groups: previous?.groups ?? [],
                    error: tos.message,
                    tosSuspended: true,
                    tosAppealUrl: tos.appealUrl,
                }, true, globalGen, accountGen);
            }
            const verify = parseVerificationRequired(message);
            if (verify !== undefined) {
                return this.recordError(accountId, {
                    status: 'error',
                    updatedAt: new Date().toISOString(),
                    groups: previous?.groups ?? [],
                    error: verify.message,
                    verificationRequired: true,
                    ...(verify.verificationUrl !== undefined ? { verificationUrl: verify.verificationUrl } : {}),
                }, true, globalGen, accountGen);
            }
            const isAuth = isPermanentAuthErrorText(message);
            return this.recordError(accountId, {
                status: 'error',
                updatedAt: new Date().toISOString(),
                groups: previous?.groups ?? [],
                error: message,
            }, isAuth, globalGen, accountGen);
        }
        finally {
            release();
        }
    }
}
