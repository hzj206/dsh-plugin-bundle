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
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseResetTime, SYSTEM_ACCOUNT_ID } from './accounts.js';
import { inspectCloudCodeAccount, parseTosSuspended, parseVerificationRequired, summarizeClaudeGptLabel, summarizeGeminiLabel, TosSuspendedError, VerificationRequiredError, } from './cloudcode.js';
import { EFFORTS } from './config.js';
import { cliHomeCredentialDir, slotHasLocalRefreshToken, syncSlotCredentialMirror } from './credential.js';
import { GPT_OSS_CONTEXT_WINDOW, UNLOCKED_CONTEXT_WINDOW } from './preflight.js';
import { classifyCliAuthPromptFromLog, delay, isInteractiveAuthPrompt, isPermanentAuthErrorText, nonInteractiveCliEnv, redactSecrets, Semaphore, } from './util.js';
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
const CLI_EFFORT_SUFFIX = /^(.+)-(xhigh|low|medium|high)$/;
function stripCliEffortLabel(displayName) {
    return displayName.replace(/\s*\((XHigh|Low|Medium|High)\)\s*$/i, '').trim();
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
    if (/^0+$/.test(value))
        return '';
    const ms = parseResetTime(value);
    if (ms !== undefined && /^\d+$/.test(value))
        return new Date(ms).toISOString();
    // `agy -p /usage` serializes unset protobuf Timestamps as Unix epoch zero
    // (`1970-01-01T00:00:00Z`), whereas Cloud Code direct returns `""`. Normalize
    // epoch zero to empty so untouched buckets do not render as "Resets now".
    if (ms !== undefined && ms <= 0)
        return '';
    return value;
}
/**
 * Parse `agy -p /usage --output-format json` output.
 * @param stdout - command stdout.
 * @returns the quota groups.
 */
export function parseUsage(stdout) {
    const parsed = JSON.parse(stdout);
    const groups = parsed.command?.data?.groups;
    if (!Array.isArray(groups))
        throw new Error('agy /usage returned no quota groups');
    return groups.map((raw) => {
        const group = raw;
        const name = String(group.name ?? '');
        const lower = name.toLowerCase();
        const kind = lower.includes('argon')
            ? 'argon'
            : (lower.includes('claude') || lower.includes('gpt') || lower.includes('3p') ? 'claude' : 'gemini');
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
        return groups.find(g => g.kind === 'gemini' || (/gemini/i.test(g.name) && !/claude|gpt|3p/i.test(g.name))) ?? groups[0];
    }
    const gemini = lower.includes('gemini');
    if (gemini) {
        return groups.find(g => g.kind === 'gemini' || (/gemini/i.test(g.name) && g.kind !== 'argon')) ?? groups[0];
    }
    return groups.find(g => g.kind === 'claude' || /claude|gpt|3p/i.test(g.name)) ?? groups[0];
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
function groupKindOf(group) {
    return group.kind ?? (/argon/i.test(group.name) ? 'argon' : (/claude|gpt|3p/i.test(group.name) ? 'claude' : 'gemini'));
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
function superseded() {
    return { status: 'error', updatedAt: new Date().toISOString(), groups: [], error: 'Account changed; refresh quota again.' };
}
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
        const fd = openSync(logPath, 'r');
        try {
            const st = fstatSync(fd);
            if (!st.isFile() || st.size <= 0 || st.mtimeMs < sinceMs - 2_000)
                return '';
            const tail = Buffer.alloc(Math.min(8_192, st.size));
            const bytes = readSync(fd, tail, 0, tail.length, st.size - tail.length);
            return tail.toString('utf8', 0, bytes);
        }
        finally {
            closeSync(fd);
        }
    }
    catch {
        return '';
    }
}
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
    scopes = new Map();
    stopped = false;
    /** Also covers any runtime preflight/recheck work surrounding readFor(). */
    scopeFor(id) {
        if (this.stopped)
            return AbortSignal.abort();
        let scope = this.scopes.get(id);
        if (!scope)
            this.scopes.set(id, scope = new AbortController());
        return scope.signal;
    }
    /** Stop queued probes and late commits without erasing persistent good data. */
    dispose() {
        this.stopped = true;
        this.invalidateScopes();
    }
    invalidateScopes() {
        for (const c of this.scopes.values())
            c.abort();
        this.scopes.clear();
    }
    unhealthyHosts = new Map();
    cliSemaphore;
    cacheFile;
    modelsTtlMs;
    transientAuthRetryDelayMs;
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
                if (value === null || typeof value !== 'object' || Array.isArray(value))
                    continue;
                const entry = value;
                if (typeof entry.at !== 'number' || !Number.isFinite(entry.at))
                    continue;
                if (entry.at > now || now - entry.at > MAX_PERSISTED_CACHE_AGE_MS)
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
                // Never spread unchecked disk data into the runtime or the UI. A
                // corrupt optional model field must not crash unrelated account rows.
                const clean = { status: 'ok', updatedAt: new Date(entry.at).toISOString(), groups };
                if (typeof snap.updatedAt === 'string')
                    clean.updatedAt = snap.updatedAt;
                if (['ULTRA', 'PRO', 'FREE', 'ENTERPRISE', 'UNKNOWN'].includes(snap.subscriptionTier ?? '') && snap.subscriptionTier)
                    clean.subscriptionTier = snap.subscriptionTier;
                if (typeof snap.subscriptionName === 'string')
                    clean.subscriptionName = snap.subscriptionName;
                if (typeof snap.argonSharedWithGemini === 'boolean')
                    clean.argonSharedWithGemini = snap.argonSharedWithGemini;
                if (Array.isArray(snap.disabledModels))
                    clean.disabledModels = snap.disabledModels.filter(m => typeof m === 'string' && m.trim());
                if (Array.isArray(snap.availableModels))
                    clean.availableModels = snap.availableModels.flatMap(m => typeof m?.id === 'string' && m.id.trim() ? [{ id: m.id, name: typeof m.name === 'string' ? m.name : m.id }] : []);
                if (snap.effortsByModel && typeof snap.effortsByModel === 'object')
                    clean.effortsByModel = Object.fromEntries(Object.entries(snap.effortsByModel).filter(([, arr]) => Array.isArray(arr) && arr.every(e => EFFORTS.includes(e))));
                if (snap.maxTokensByModel && typeof snap.maxTokensByModel === 'object')
                    clean.maxTokensByModel = Object.fromEntries(Object.entries(snap.maxTokensByModel).filter(([, limit]) => Number.isSafeInteger(limit) && limit > 0));
                this.cached.set(accountId, { snapshot: clean, at: entry.at });
                if (typeof entry.modelsFetchedAt === 'number' && Number.isFinite(entry.modelsFetchedAt) && entry.modelsFetchedAt <= now) {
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
        return hit !== undefined && !this.errorBackoff.has(accountId) && Date.now() - hit.at < this.ttlMs;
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
        const scope = this.scopeFor(accountId);
        if (scope.aborted)
            return superseded();
        const running = this.inflight.get(accountId);
        if (running?.scope === scope) {
            running.refreshModels ||= refreshModels;
            return running.promise;
        }
        const now = Date.now();
        const hit = this.cached.get(accountId);
        const backedOff = this.errorBackoff.get(accountId);
        if (!force) {
            // A newer rejection takes precedence even over a still-fresh success.
            // Retain strikes until a successful read, including after the timer expires.
            if (backedOff && now < backedOff.until)
                return backedOff.snapshot;
            if (!backedOff && !refreshModels && hit && now - hit.at < this.ttlMs)
                return hit.snapshot;
        }
        // A replacement must never race its predecessor in the same CLI home.
        const start = async () => {
            if (running)
                await running.promise.catch(() => undefined);
            if (scope.aborted)
                return superseded();
            const result = await this.fetch(accountId, env, layout, credentialOptions, scope);
            return scope.aborted ? superseded() : result;
        };
        const promise = start().finally(() => {
            if (this.inflight.get(accountId)?.promise === promise)
                this.inflight.delete(accountId);
        });
        this.inflight.set(accountId, { promise, scope, refreshModels });
        return promise;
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
        this.invalidateScopes();
        this.cached.clear();
        this.modelsFetchedAt.clear();
        this.errorBackoff.clear();
        this.unhealthyHosts.clear();
        this.saveDiskCache();
    }
    /** Forget the cached snapshot and error backoff of one account. */
    clearAccount(accountId) {
        this.scopes.get(accountId)?.abort();
        this.scopes.delete(accountId);
        const changed = this.cached.delete(accountId);
        this.modelsFetchedAt.delete(accountId);
        this.errorBackoff.delete(accountId);
        if (changed)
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
    recordError(accountId, snapshot, isAuthFailure) {
        if (snapshot.error)
            snapshot.error = redactSecrets(snapshot.error);
        const prevStrikes = this.errorBackoff.get(accountId)?.strikes ?? 0;
        if (isAuthFailure && this.cached.delete(accountId)) {
            this.modelsFetchedAt.delete(accountId);
            this.saveDiskCache();
        }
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
    async fetch(accountId, env, layout, credentialOptions, scope = this.scopeFor(accountId)) {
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
                if (scope.aborted)
                    return superseded();
                if (inspected !== undefined) {
                    const snapshot = {
                        status: 'ok',
                        updatedAt: new Date().toISOString(),
                        groups: inspected.groups,
                        subscriptionTier: inspected.subscriptionTier,
                        ...(inspected.subscriptionName !== undefined ? { subscriptionName: inspected.subscriptionName } : {}),
                        availableModels: inspected.models,
                        effortsByModel: inspected.effortsByModel,
                        maxTokensByModel: inspected.maxTokensByModel,
                        disabledModels: inspected.disabledModels,
                        argonSharedWithGemini: inspected.argonSharedWithGemini,
                    };
                    this.errorBackoff.delete(accountId);
                    const now = Date.now();
                    this.cached.set(accountId, { snapshot, at: now });
                    if (inspected.models.length > 0)
                        this.modelsFetchedAt.set(accountId, now);
                    this.saveDiskCache();
                    return snapshot;
                }
                if (!allowCliFallback) {
                    return this.recordError(accountId, {
                        status: 'error',
                        updatedAt: new Date().toISOString(),
                        groups: [],
                        error: 'No saved credential found for this backup account.',
                    }, true);
                }
            }
            catch (cloudError) {
                if (scope.aborted)
                    return superseded();
                if (cloudError instanceof VerificationRequiredError) {
                    return this.recordError(accountId, {
                        status: 'error',
                        updatedAt: new Date().toISOString(),
                        groups: this.cached.get(accountId)?.snapshot.groups ?? [],
                        error: cloudError.message,
                        verificationRequired: true,
                        ...(cloudError.verificationUrl !== undefined ? { verificationUrl: cloudError.verificationUrl } : {}),
                    }, true);
                }
                if (cloudError instanceof TosSuspendedError) {
                    return this.recordError(accountId, {
                        status: 'error',
                        updatedAt: new Date().toISOString(),
                        groups: this.cached.get(accountId)?.snapshot.groups ?? [],
                        error: cloudError.message,
                        tosSuspended: true,
                        tosAppealUrl: cloudError.appealUrl,
                    }, true);
                }
                // `inspectCloudCodeAccount` throws only after reading a real local OAuth
                // credential and querying Cloud Code PA. Do not redundantly spawn
                // `agy -p /usage` on top of an upstream 401/403/429/network error — doing
                // so doubles upstream traffic, leaks Windows WinCred into backup slots,
                // and leaves behind extra `acp.log.<pid>` files.
                const message = redactSecrets(cloudError instanceof Error ? cloudError.message : String(cloudError));
                const isAuth = isPermanentAuthErrorText(message) || /HTTP 403|forbidden/i.test(message);
                return this.recordError(accountId, {
                    status: 'error',
                    updatedAt: new Date().toISOString(),
                    groups: this.cached.get(accountId)?.snapshot.groups ?? [],
                    error: message,
                }, isAuth);
            }
        }
        const binary = this.binary();
        if (binary === undefined)
            return { status: 'error', updatedAt: new Date().toISOString(), groups: [], error: 'agy binary not resolved yet' };
        const previous = this.cached.get(accountId)?.snapshot;
        const probeEnv = nonInteractiveCliEnv(env);
        const release = await this.cliSemaphore.acquire();
        try {
            if (scope.aborted)
                return superseded();
            if (layout !== undefined)
                syncSlotCredentialMirror(layout);
            const hasLocalRefresh = layout !== undefined && slotHasLocalRefreshToken(layout);
            // Run `/usage` first and `models` sequentially afterwards so two `agy`
            // processes never race to refresh/write the same OAuth credential file,
            // and error paths (ToS/auth/offline) skip the extra `models` spawn.
            // `agy`'s `keyringAuth` has a hard 10s timeout with zero retries and falls
            // through to an interactive login prompt on transient network EOF/TLS spikes;
            // detect those via `cli.log` and retry once instead of falsely branding the
            // account as permanently expired.
            let result = { code: null, stdout: '', stderr: '' };
            let runStartedAt = Date.now();
            let elapsedMs = 0;
            for (let attempt = 0; attempt < 2; attempt += 1) {
                if (scope.aborted)
                    return superseded();
                runStartedAt = Date.now();
                result = await this.run([binary, '-p', '/usage', '--output-format', 'json'], 45_000, probeEnv);
                if (scope.aborted)
                    return superseded();
                elapsedMs = Date.now() - runStartedAt;
                if (result.code === 0)
                    break;
                const attemptErr = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join('\n');
                if (!isInteractiveAuthPrompt(attemptErr))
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
                if (isInteractiveAuthPrompt(rawErr)) {
                    const logCause = classifyCliAuthPromptFromLog(readRecentCliLogTail(layout, runStartedAt));
                    const isTransientRefresh = logCause === 'transient_network'
                        || (logCause !== 'invalid_grant' && hasLocalRefresh && elapsedMs >= KEYRING_TIMEOUT_ELAPSED_MS);
                    if (isTransientRefresh) {
                        return this.recordError(accountId, {
                            status: 'error',
                            updatedAt: new Date().toISOString(),
                            groups: previous?.groups ?? [],
                            error: 'OAuth 令牌刷新因网络超时或代理波动暂时失败（凭据未失效，稍后自动重试）。',
                        }, false);
                    }
                    return this.recordError(accountId, {
                        status: 'error',
                        updatedAt: new Date().toISOString(),
                        groups: previous?.groups ?? [],
                        error: 'Authentication required: 该账号登录凭据已失效或尚未登录，请在设置中重新登录或导入凭据。',
                    }, true);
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
                    }, true);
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
                    }, true);
                }
                const isAuth = isPermanentAuthErrorText(safeErr);
                return this.recordError(accountId, {
                    status: 'error',
                    updatedAt: new Date().toISOString(),
                    groups: previous?.groups ?? [],
                    error: safeErr.slice(0, 400),
                }, isAuth);
            }
            // Mirror freshly refreshed 1h access_token back into `<appDir>` so `agy acp` reuses it directly.
            if (layout !== undefined)
                syncSlotCredentialMirror(layout);
            const rawGroups = parseUsage(result.stdout);
            const lastModelsAt = this.modelsFetchedAt.get(accountId) ?? 0;
            const shouldFetchModels = cliOnly && (this.inflight.get(accountId)?.refreshModels
                || !previous?.availableModels?.length || Date.now() - lastModelsAt >= this.modelsTtlMs);
            const modelsResult = shouldFetchModels
                ? await this.run([binary, 'models'], 30_000, probeEnv).catch(() => undefined)
                : undefined;
            if (scope.aborted)
                return superseded();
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
            this.errorBackoff.delete(accountId);
            this.cached.set(accountId, { snapshot, at: now });
            if (hasCliModels)
                this.modelsFetchedAt.set(accountId, now);
            this.saveDiskCache();
            return snapshot;
        }
        catch (error) {
            if (scope.aborted)
                return superseded();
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
                }, true);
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
                }, true);
            }
            const isAuth = isPermanentAuthErrorText(message);
            return this.recordError(accountId, {
                status: 'error',
                updatedAt: new Date().toISOString(),
                groups: previous?.groups ?? [],
                error: message,
            }, isAuth);
        }
        finally {
            release();
        }
    }
}
