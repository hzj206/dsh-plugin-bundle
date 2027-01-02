/**
 * Process, session, and conversation orchestration for the Antigravity ACP
 * provider. One `agy acp` front serves every conversation; each DSH session
 * (and each auxiliary purpose within it) owns one ACP session whose history
 * advances incrementally, so subagents and the main conversation run
 * concurrently without sharing a turn.
 * @module dsh-llm-antigravity-acp/runtime
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { freemem, homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { LlmError } from '@deepseek-ai/dsh-llm';
import { AccountHealthStore, DEFAULT_TOS_APPEAL_URL, readActiveAccountRecord, readSessionAccountPins, writeActiveAccountRecord, writeSessionAccountPins, } from './account-health.js';
import { AcpProcess } from './acp-process.js';
import { applyModelAndEffort, detachBridge, freshReanswer, historyPrefixIntact, inspectSessionBootHealth, isOwnMessage, MAIN_PURPOSE, mountBridge, pendingInput, permissionState, planPrompt, } from './acp-session.js';
import { AccountPool, accountProfileOf, accountVisibleModels, buildLayouts, ensureLayout, familyForModel, loginCommand, pluginHome, proxyUrlFromEnv, readAccountEmail, readAccountIdentity, SYSTEM_ACCOUNT_ID, TRANSIENT_COOLDOWN_MS, } from './accounts.js';
import { ModelCatalog, intersectVisible, isListedModel, nearestEffort } from './catalog.js';
import { AuthRejectedError, isTosSuspensionText, isVerificationText, parseAcpTierMeta, pingCloudCodeWarmup, TosSuspendedError, VerificationRequiredError, } from './cloudcode.js';
import { asDegradeAction, asEffort, asEngineMode, asQuotaSwitchThreshold, asWeeklyWarmupGroups, current, DEFAULT_QUOTA_SWITCH_THRESHOLD, DEFAULT_WEEKLY_WARMUP_GROUPS, EFFORTS, } from './config.js';
import { AcpTurn, AWAIT_TOOL, AWAIT_TOOL_NAME, CALL_TOOL, CALL_TOOL_NAME, degradedRouteError, INVALID_ARGUMENT_NOTICE, isModelCapacityFailure, isReanswerFailure, pumpStep, relayNotice } from './conversation.js';
import { unifiedEnabled } from './credential-files.js';
import { hasDualChannelCredentials, latestSlotTokenState, readStoredCredential, readStoredCredentialFileRaw, unlockAccountKeychain, writeSlotCredentialFile, } from './credential.js';
import { AGENT_TOOL_PREFIX, canIncrementallyUpdateSystem, classifySystemMessage, cloakProse, diffSystemUpdate, inputPrompt, LOCKED_REPLAY_BUDGET_BYTES, prepareNativeRequest, renderFullToolContracts, renderTranscript, replayPromptWithStats, resolveReplaySystemPrompt, sanitizeSystemPrompt, splitSystem, systemBaselineText, systemMessageText, UNLOCKED_REPLAY_BUDGET_BYTES, } from './history.js';
import { labeled } from './labels.js';
import { JsonRpcClosedError, JsonRpcRemoteError } from './jsonrpc.js';
import { McpBridge } from './mcp-bridge.js';
import { assertSupportedAgyVersion, BRIDGE_AGENT, checkUnlock, defaultPatchScript, GPT_OSS_CONTEXT_WINDOW, LOCKED_CONTEXT_WINDOW, loginArgs, prepareHome, presetContextWindowFor, readVersion, resolveAgyBinary, supportsUnifiedLogin, syncBridgeAgent, syncOAuthToken, UNLOCKED_CONTEXT_WINDOW, } from './preflight.js';
import { blockingExhaustedBucket, effectiveRemainingFraction, groupKindOf, isBucketActive, isShortBucket, isWeeklyBucket, QUOTA_EXHAUSTED_FRACTION, QuotaReader, resolveModelQuota, } from './quota.js';
import { AUTO_WARMUP_SCAN_INTERVAL_MS, AUTO_WARMUP_STEP_DELAY_MS, AUTO_WARMUP_STEP_JITTER_MS, collectWeeklyWarmupBuckets, MANUAL_WARMUP_ACCOUNT_CONCURRENCY, MANUAL_WARMUP_BUCKET_DELAY_MS, pendingWeeklyWarmupFamilies, pickWarmupModelForGroup, WARMUP_POST_REFRESH_DELAY_MS, warmupAccountKey, WarmupHistoryStore, } from './warmup.js';
import { RouteHealth } from './route-health.js';
import { RunFingerprintCache } from './run-fingerprint.js';
import { SessionStore } from './session-store.js';
import { newSlot, rebaseSlot, slotDeniesModel, slotDisablesModel } from './slots.js';
import { answerPermission as decidePermission, boundBridgeContent, consumeToolDelta, filterToolsForEngineMode, MAX_BRIDGE_RESULT_BYTES, MAX_EAGER_BRIDGE_TOOL_BYTES, resolveActiveToolSchemas, splitUtf8Prefix, toBridgeTools, } from './tool-bridge.js';
import { countCheckpointSteps, countCompletedModelSteps, detectUsageTableSource, isGemini4Flagship, isHighReasoningEffort, peekSessionUsageState, readGenUsageAfter, readModelStepTail, readModelStepsAfter, sessionDbPath, } from './usage-db.js';
import { UsageLedgerStore, } from './usage-stats.js';
import { delay, digest, isPermanentAuthErrorText, KeyedMutex, nonInteractiveCliEnv, redactSecrets } from './util.js';
import { parseImportedCredential, parseOAuthBlob, readWindowsCredential, WINCRED_TARGET, WINCRED_UNIFIED_TARGET, WINCRED_UNIFIED_USERNAME, WINCRED_USERNAME, writeWindowsCredential, } from './wincred.js';
const DISCOVERY_TOOL_NAMES = new Set(['tool_list', 'ops_discover_tools']);
/** Only a fresh session with a different tool set can repair a failed read-only discovery exchange. */
function canRebuildDiscovery(conv, turn, messages) {
    if (conv.purpose !== MAIN_PURPOSE || !conv.dshSessionId || turn.calls.size === 0 || turn.pendingCalls.size > 0)
        return false;
    if (turn.hasAnswerText || turn.abandoned)
        return false;
    if (![...conv.toolNames].some(name => !conv.advertisedToolNames.has(name)))
        return false;
    const completed = new Set(messages.flatMap(m => m.role === 'tool' && !m.isError ? [m.toolCallId] : []));
    return [...turn.calls.values()].every(call => DISCOVERY_TOOL_NAMES.has(call.name) && completed.has(call.id));
}
// The tool-bridge helpers stay importable from this module for existing consumers.
export { boundBridgeContent, boundBridgeToolText, compactBridgeTool, consumeToolDelta, filterToolsForEngineMode, MAX_BRIDGE_RESULT_BYTES, MAX_EAGER_BRIDGE_TOOL_BYTES, NATIVE_OVERLAPPING_DSH_TOOLS, resolveActiveToolSchemas, } from './tool-bridge.js';
/** Parked calls answer with a still-running notice before Gemini cache TTL expiry and agy's 180-second MCP deadline. */
export const DEFAULT_RELAY_AFTER_MS = 85_000;
const DEFAULT_SUBAGENT_SESSION_TTL_MS = 45_000;
const DEFAULT_IDLE_PROCESS_TTL_MS = 180_000;
const SWEEP_INTERVAL_MS = 15_000;
const LOW_MEMORY_BYTES = 1.5 * 1024 * 1024 * 1024;
const LOW_MEMORY_IDLE_TTL_MS = 60_000;
/** Short in-memory cache for Windows Credential Manager PowerShell reads to avoid spawning `powershell.exe` + `csc.exe` on every panel open. */
const WINCRED_READ_CACHE_TTL_MS = 30_000;
/** Automatic re-answers granted for one identical request before a degraded answer is delivered as it is. Matches the harness request-retry budget so the plugin never gives up while DSH would still retry. */
const MAX_REANSWERS_PER_REQUEST = 4;
/**
 * Automatic re-answers granted across every step of one user turn (the steps
 * that answer the same latest user message). Without it each tool step is a new
 * request and would get a fresh per-request budget, so one user turn could be
 * refused and re-rolled dozens of times.
 */
const MAX_REANSWERS_PER_USER_TURN = 4;
/** Consecutive warm transport retries allowed on the same live ACP session before falling back to rebuild. */
const MAX_WARM_TRANSPORT_RETRIES = 3;
/**
 * Re-answers that stay in the same ACP session before the next one is forced into a
 * fresh session. The fallback pool's block-quantized prefix cache keeps matching a
 * warm session's prefix, so a reroll that already failed once rarely escapes in place.
 */
const SAME_SESSION_REANSWERS = 2;
/** ACP `clientInfo.name` in `bridge` mode, matching the official Antigravity client identity. */
const ACP_CLIENT_NAME = 'antigravity';
/** ACP `clientInfo.name` in `native` mode, identifying DeepSeek Harness directly. */
export const NATIVE_ACP_CLIENT_NAME = 'deepseek-harness';
/** ACP `clientInfo.version` when `agy --version` reports no semver. */
const FALLBACK_ACP_CLIENT_VERSION = '1.5.5';
/** Failure text of a provider whose account list is empty, which only the settings page can fix. */
const NO_ACCOUNT_MESSAGE = '没有可用的 Antigravity 账号，请在设置页添加账号或使用本机登录。';
const CONTINUE_PROMPT = 'Continue exactly where your previous output stopped. Do not repeat any earlier text.';
const REROLL_CONTINUATION_PROMPT = '[HARNESS_NOTICE] Your previous attempt was discarded before reaching the user because upstream routed it to a degraded fallback node without executing any tools. Disregard any prior unexecuted draft, inspect the full context and workspace with your tools as needed, and complete my latest request above from scratch.';
/** Retry delays when an `agy` session worker booted with failed `ListExperiments` or `dsh-bridge` fallback. */
const SESSION_BOOT_RETRY_DELAYS_MS = [250, 750];
/** Marker for a transient ACP worker boot failure (`ListExperiments` / `dsh-bridge` fallback) that must not erase persisted sessions. */
class SessionBootDegradedError extends Error {
}
/** Owner of the ACP processes, the MCP bridge, and every conversation. */
export class AntigravityRuntime {
    host;
    bridge;
    catalog;
    quota;
    /** Gemini home of the account that owns the shared model catalog. */
    primaryHome;
    platform;
    activeAccountFile;
    sessionAccountsFile;
    health;
    usageLedger;
    warmupHistory;
    sessions;
    pool;
    slots = new Map();
    quotaRefreshTasks = new Set();
    quotaRefreshInFlight = new Set();
    quotaSweepAt = 0;
    quotaWarmupTasks = new Set();
    autoWarmupTimer;
    autoWarmupRunning = false;
    manualWarmupCount = 0;
    warmupUnhealthyHosts = new Map();
    logins = new Map();
    /** Per-account login lifecycle generation bumped on every cancel/restart to invalidate superseded in-flight logins. */
    loginGenerations = new Map();
    /** In-flight `agy acp --login` children spawned before `readLoginUrl` settles so cancel/dispose terminates them immediately. */
    startingLogins = new Map();
    sessionAccountPins;
    activeAccountId;
    /** Monotonic epoch bumped on local credential mutations so stale background refreshes never clobber fresh slots. */
    identityEpoch = 0;
    binary;
    lastError;
    lastAccount;
    conversations = new Map();
    tenants = new Map();
    /** Recently detached tenants kept authorized briefly while `session/close` drains `notifications/cancelled` and `DELETE`. */
    closingTenants = new Map();
    /** Per-turn call-id tags already issued or observed in history; keeps `<rootCallId>:ptc:<n>` unique session-wide. */
    usedTurnTags = new Set();
    mutex = new KeyedMutex();
    /** Serializes Windows active-account credential swaps so concurrent clicks cannot race. */
    switchMutex = new KeyedMutex();
    /** Serializes capacity checks and session creation so concurrent requests cannot overshoot maxLiveSessions. */
    capacityMutex = new KeyedMutex();
    /** Serializes pre-execution `gen_metadata` checks for parallel tool calls within the same conversation. */
    gateMutex = new KeyedMutex();
    /** Serializes binary unlock checks/patches per executable path across concurrent slots. */
    unlockMutex = new KeyedMutex();
    /** Serializes per-account weekly quota warmup so concurrent manual/auto triggers never double-ping. */
    warmupMutex = new KeyedMutex();
    /** Re-answer and one-shot discovery rebuild budget of each conversation's current user turn; survives ACP session replacement. */
    turnBudgets = new WeakMap();
    /** Latest real context window ceiling observed from `agy` `gen_metadata` (`f1.9.10.4`), keyed by `${accountId}\0${model}`. */
    observedAgyWindows = new Map();
    /** `${accountId}\0${model}` keys whose `observedAgyWindows` entry was seeded from `session-index.json` (not yet refreshed by a live turn). */
    persistedAgyWindows = new Set();
    fingerprints = new RunFingerprintCache();
    winCredReadCache = new Map();
    runCmd;
    sweeper;
    lastTurn;
    overrides = {};
    disposed = false;
    disposing;
    /** @param host - host services. */
    constructor(host) {
        this.host = host;
        this.platform = host.platform ?? process.platform;
        const layouts = this.resolveLayouts(host.config);
        this.pool = new AccountPool(layouts);
        for (const layout of layouts) {
            this.slots.set(layout.id, newSlot(layout, this.platform));
        }
        // The plugin's own data (session index, catalog cache) lives in the primary
        // account's directory when there is one. A provider with no account at all
        // keeps it under the plugin home, so a list the user emptied still boots and
        // can gain an account from the settings page afterwards.
        this.primaryHome = (this.pool.get(SYSTEM_ACCOUNT_ID) ?? layouts[0])?.geminiDir ?? pluginHome(host.config.home);
        this.activeAccountFile = join(this.primaryHome, 'active-account.json');
        this.sessionAccountsFile = join(this.primaryHome, 'session-accounts.json');
        this.health = new AccountHealthStore(join(this.primaryHome, 'account-health.json'));
        this.usageLedger = new UsageLedgerStore(join(this.primaryHome, 'usage-ledger.json'), { platform: this.platform });
        this.warmupHistory = new WarmupHistoryStore(join(this.primaryHome, 'warmup-history.json'));
        this.activeAccountId = this.resolveInitialActiveAccount(layouts);
        this.sessionAccountPins = readSessionAccountPins(this.sessionAccountsFile);
        for (const [sid, entry] of [...this.sessionAccountPins.entries()]) {
            if (!this.slots.has(entry.accountId))
                this.sessionAccountPins.delete(sid);
        }
        this.sessions = new SessionStore(join(this.primaryHome, 'session-index.json'));
        for (const entry of this.sessions.list().sort((a, b) => a.updatedAt - b.updatedAt)) {
            if (entry.accountId.length > 0 && entry.model !== undefined && entry.agyContextWindow !== undefined && entry.agyContextWindow > 0) {
                const winKey = this.observedWindowKey(entry.accountId, entry.model);
                this.observedAgyWindows.set(winKey, entry.agyContextWindow);
                this.persistedAgyWindows.add(winKey);
            }
        }
        this.catalog = new ModelCatalog(join(this.primaryHome, 'catalog.json'));
        this.catalog.applyVisibility(this.providerVisible());
        this.bridge = new McpBridge({
            listTools: tenantKey => this.listTools(tenantKey),
            callTool: request => this.callTool(request),
            authorize: (tenantKey, bearerToken) => this.authorizeTenant(tenantKey, bearerToken),
        }, { keepAliveMs: host.config.keepAliveMs, log: message => host.log.info(message) });
        this.runCmd = async (argv, timeoutMs, env) => {
            const target = env?.AGY_WINCRED_TARGET;
            const isWinCredCall = target !== undefined && argv[0]?.toLowerCase() === 'powershell.exe';
            if (isWinCredCall && env?.AGY_WINCRED_PAYLOAD_B64 !== undefined) {
                this.winCredReadCache.clear();
                return this.host.runCommand(argv, timeoutMs, env);
            }
            if (isWinCredCall) {
                const hit = this.winCredReadCache.get(target);
                if (hit !== undefined && Date.now() - hit.at < WINCRED_READ_CACHE_TTL_MS) {
                    return hit.output;
                }
                const output = await this.host.runCommand(argv, timeoutMs, env);
                if (output.code === 0) {
                    this.winCredReadCache.set(target, { output, at: Date.now() });
                }
                return output;
            }
            return this.host.runCommand(argv, timeoutMs, env);
        };
        this.quota = new QuotaReader(() => {
            if (this.binary !== undefined)
                return this.binary;
            try {
                this.binary = resolveAgyBinary(this.host.config.command);
                return this.binary;
            }
            catch {
                return undefined;
            }
        }, this.runCmd, host.config.quotaTtlMs, host.cloudCodeTransport, undefined, undefined, {
            cacheFile: join(this.primaryHome, 'quota-cache.json'),
            version: () => this.primaryPreflight()?.version,
            platform: this.platform,
        });
        for (const slot of this.slots.values()) {
            const persistedSnap = this.quota.peekFor(slot.layout.id);
            if (persistedSnap !== undefined && persistedSnap.status === 'ok') {
                this.applyQuotaToSlot(slot, persistedSnap);
            }
        }
        void this.refreshAccountEmails();
        this.sweeper = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
        this.sweeper.unref?.();
        this.syncAutoWarmupTimer();
    }
    invalidateWinCredCache() {
        this.winCredReadCache.clear();
    }
    resolveInitialActiveAccount(layouts) {
        const persisted = readActiveAccountRecord(this.activeAccountFile);
        if (persisted !== undefined && layouts.some(l => l.id === persisted.accountId)) {
            return persisted.accountId;
        }
        if (this.platform === 'win32') {
            return layouts.find(l => l.system)?.id;
        }
        return undefined;
    }
    /**
     * Windows-safe credential read options for one account slot.
     * The machine account (`system: true`) owns Windows Credential Manager; every
     * non-system account runs in an isolated `USERPROFILE` + `WSL_INTEROP` file
     * sandbox and reads only its own `antigravity-oauth-token` file, allowing true
     * concurrent multi-account execution on Windows.
     */
    credentialOptionsFor(slot) {
        const cliOnly = this.cliOnlyQuota();
        if (this.platform !== 'win32') {
            return cliOnly ? { cliOnlyQuota: true } : {};
        }
        return {
            useWindowsCredentialManager: slot.layout.system,
            syncFileOnWinCredRead: slot.layout.system,
            // Non-system Windows slots run `agy` with `USERPROFILE=<slot.homeDir>` and
            // `WSL_INTEROP=dsh-isolated-slot`, so CLI fallback stays strictly isolated
            // to that slot and never reads Windows Credential Manager.
            allowCliFallback: true,
            ...(cliOnly ? { cliOnlyQuota: true } : {}),
        };
    }
    /**
     * Record the binding of one conversation so a later process can resume it.
     * Only a main conversation that is clean and fully identified is durable.
     * @param conv - the conversation to record.
     */
    persistConversation(conv) {
        if (conv.purpose !== MAIN_PURPOSE
            || conv.dshSessionId === undefined
            || conv.key.startsWith('anon-')
            || conv.sessionId === undefined
            || conv.accountId === undefined
            || conv.systemHash === undefined
            || conv.knownIds === undefined
            || conv.dirty
            || conv.resumeTransportKey !== undefined) {
            return;
        }
        const observedWindow = conv.model !== undefined
            ? this.observedAgyWindows.get(this.observedWindowKey(conv.accountId, conv.model))
            : undefined;
        this.sessions.save(conv.dshSessionId, {
            acpSessionId: conv.sessionId,
            accountId: conv.accountId,
            engineMode: conv.engineMode ?? this.engineMode(),
            promptCloak: conv.promptCloak ?? (conv.engineMode === 'native' ? false : true),
            ...(conv.sessionCwd !== undefined ? { sessionCwd: conv.sessionCwd } : {}),
            ...(conv.model !== undefined ? { model: conv.model } : {}),
            ...(observedWindow !== undefined && observedWindow > 0 ? { agyContextWindow: observedWindow } : {}),
            systemHash: conv.systemHash,
            ...(conv.leadingSystemText !== undefined ? { leadingSystemText: conv.leadingSystemText } : {}),
            ...(conv.lastSystemText !== undefined ? { lastSystemText: conv.lastSystemText } : {}),
            ...(conv.pendingNextPromptText.length > 0 ? { pendingNextPromptText: [...conv.pendingNextPromptText] } : {}),
            knownIds: [...conv.knownIds],
            advertisedTools: conv.advertisedTools.map(t => ({ ...t })),
            knownTools: [...conv.knownTools.entries()],
            issuedIds: [...conv.issuedIds],
        });
    }
    /**
     * Build the account layouts, degrading to the machine account when the
     * declared list is malformed: one bad entry must not take the provider down.
     */
    resolveLayouts(config) {
        const accounts = this.overrides.accounts ?? current(config.accounts) ?? [];
        try {
            return buildLayouts({ home: config.home, accounts });
        }
        catch (error) {
            this.host.log.warn(`antigravity-acp: ${error instanceof Error ? error.message : String(error)}; falling back to the machine account only`);
            return buildLayouts({
                home: config.home,
                accounts: [{ id: SYSTEM_ACCOUNT_ID, displayName: '', home: '', enabled: true, env: {}, contextWindow: 0, system: true, visibleModels: [] }],
            });
        }
    }
    /** Configured context window (0 = auto). */
    configuredContextWindow() {
        return this.overrides.contextWindow ?? current(this.host.config.contextWindow);
    }
    /**
     * Declared context window of every family.
     * @returns tokens.
     */
    contextWindow() {
        const configured = this.configuredContextWindow();
        if (configured > 0)
            return configured;
        return this.primaryPreflight()?.unlock.status === 'unlocked' ? UNLOCKED_CONTEXT_WINDOW : LOCKED_CONTEXT_WINDOW;
    }
    /**
     * Declared context window of one family: a global default, narrowed by every
     * account that can serve the model. An account may only shrink the window,
     * never widen it beyond the global value. Claude 5.5 shares the 1M pool when
     * the binary is unlocked; GPT-OSS 120B keeps its own 128K-class window.
     * @param model - family id.
     * @returns tokens.
     */
    contextWindowFor(model) {
        const fallback = this.baseContextWindow(model);
        const candidates = this.pool.list().filter(layout => layout.enabled && this.servesModel(layout.id, model));
        if (candidates.length === 0)
            return fallback;
        const windows = candidates.map(layout => layout.contextWindow > 0 ? Math.min(layout.contextWindow, fallback) : fallback);
        return Math.min(...windows);
    }
    baseContextWindow(model) {
        const configured = this.configuredContextWindow();
        if (configured > 0)
            return model.startsWith('gpt-oss') ? Math.min(configured, GPT_OSS_CONTEXT_WINDOW) : configured;
        if (model.startsWith('gpt-oss'))
            return GPT_OSS_CONTEXT_WINDOW;
        const discovered = this.catalog.maxTokensFor(model);
        const ceiling = this.primaryPreflight()?.unlock.status === 'unlocked' ? UNLOCKED_CONTEXT_WINDOW : LOCKED_CONTEXT_WINDOW;
        return discovered !== undefined && discovered > 0 ? Math.min(discovered, ceiling) : ceiling;
    }
    observedWindowKey(accountId, model) {
        return `${accountId}\0${model}`;
    }
    resolveAccountForSession(sessionId) {
        if (sessionId !== undefined && sessionId.length > 0) {
            for (const conv of this.conversations.values()) {
                if (conv.dshSessionId === sessionId && conv.accountId !== undefined)
                    return conv.accountId;
            }
            const pinned = this.sessionAccountPins.get(sessionId)?.accountId;
            if (pinned !== undefined && this.slots.has(pinned))
                return pinned;
            const persisted = this.sessions.get(sessionId)?.accountId;
            if (persisted !== undefined && this.slots.has(persisted))
                return persisted;
        }
        if (this.lastAccount !== undefined && this.slots.has(this.lastAccount))
            return this.lastAccount;
        if (this.activeAccountId !== undefined && this.slots.has(this.activeAccountId))
            return this.activeAccountId;
        return this.pool.list().find(l => l.enabled)?.id;
    }
    /**
     * Safe real-token compaction guard strictly below `agy`'s silent internal
     * `STEP_TYPE_CHECKPOINT` trigger (`786,432` unlocked / `204,800` locked).
     * Keeps DSH's visible `compaction/summary` ahead of `agy`'s invisible checkpoint.
     */
    agySafeCompactionTokensFor(model, sessionId) {
        if (model !== undefined && model.startsWith('gpt-oss'))
            return undefined;
        const accountId = this.resolveAccountForSession(sessionId);
        const slot = accountId !== undefined ? this.slots.get(accountId) : undefined;
        const preflight = slot?.preflight ?? this.primaryPreflight();
        const declared = model !== undefined && model.length > 0 ? this.contextWindowFor(model) : this.contextWindow();
        const dsh80 = Math.floor(declared * 0.8);
        const winKey = accountId !== undefined && model !== undefined && model.length > 0
            ? this.observedWindowKey(accountId, model)
            : undefined;
        const observed = winKey !== undefined ? this.observedAgyWindows.get(winKey) : undefined;
        const isStalePreUnlock = winKey !== undefined
            && this.persistedAgyWindows.has(winKey)
            && preflight?.unlock.status === 'unlocked'
            && observed !== undefined
            && observed < 700_000
            && declared > 512_000;
        if (observed !== undefined && observed > 0 && !isStalePreUnlock) {
            // Guard at 76% of the real window `agy` reported in `gen_metadata` (`f1.9.10.4`),
            // strictly below `agy`'s 80% silent `STEP_TYPE_CHECKPOINT`.
            return Math.min(Math.min(740_000, Math.floor(observed * 0.76)), dsh80);
        }
        if (preflight === undefined)
            return undefined;
        // Fall back to preflight unlock state when no live `gen_metadata` window applies yet.
        const agySafe = preflight.unlock.status === 'unlocked' ? 740_000 : 200_000;
        return Math.min(agySafe, dsh80);
    }
    /**
     * Effort one family will actually run at: the nearest offered effort, or the
     * one baked into a fixed-variant id such as `gpt-oss-120b-medium`.
     * @param model - family id.
     * @param requested - effort the caller asked for.
     * @returns the effort to apply.
     */
    effectiveEffort(model, requested) {
        const offered = this.catalog.effortsFor(model);
        if (offered.length > 0)
            return nearestEffort(requested, offered);
        return this.catalog.fixedEffort(model) ?? requested;
    }
    /** Default effort. */
    defaultEffort() {
        return this.overrides.defaultEffort ?? current(this.host.config.defaultEffort);
    }
    /** Current provider alias; never used as a route id. */
    displayName() {
        return (this.overrides.displayName ?? current(this.host.config.displayName) ?? '').trim() || 'Antigravity';
    }
    /** Saved aliases include temporarily undiscovered models. */
    modelDisplayNames() {
        return { ...(this.overrides.modelDisplayNames ?? current(this.host.config.modelDisplayNames) ?? {}) };
    }
    /** Resolve a presentation label without mutating the canonical catalog. */
    modelDisplayName(id, fallback) {
        const names = this.overrides.modelDisplayNames ?? current(this.host.config.modelDisplayNames) ?? {};
        return Object.hasOwn(names, id) && names[id]?.trim() ? names[id].trim() : fallback;
    }
    /** Maximum automatic long-decode continuations. */
    longDecodeContinuations() {
        return this.overrides.longDecodeContinuations ?? current(this.host.config.longDecodeContinuations);
    }
    /**
     * Active ACP agent engine mode: the settings-card override, then the volatile
     * config field, then `bridge`.
     * @returns the active engine mode.
     */
    engineMode() {
        return this.overrides.engineMode
            ?? asEngineMode(current(this.host.config.engineMode))
            ?? 'bridge';
    }
    /**
     * Configured `bridge`-mode prompt-cloaking preference: the settings-card
     * override, then the volatile config field, then `true`.
     * @returns true when `bridge` mode should cloak outgoing prompts and tool descriptions.
     */
    promptCloak() {
        const raw = this.overrides.promptCloak ?? current(this.host.config.promptCloak);
        return typeof raw === 'boolean' ? raw : true;
    }
    /**
     * Effective prompt-cloaking state for `mode`: active only in `bridge` mode
     * when {@link promptCloak} is enabled; always `false` in `native` mode.
     */
    effectivePromptCloak(mode = this.engineMode()) {
        return mode === 'bridge' && this.promptCloak();
    }
    /**
     * Per-family `fast_decode` ceilings from the volatile config field, read on
     * every verdict so a profile edit applies to the next step.
     * @returns the configured ceilings; families left out use the defaults.
     */
    fastDecodeWallTps() {
        const raw = current(this.host.config.fastDecodeWallTps);
        return raw !== null && typeof raw === 'object' ? raw : {};
    }
    /**
     * Whether DSH automatic compaction pressure is calibrated from real billed
     * Antigravity provider usage rather than heuristic character estimates.
     * @returns true when real-usage calibration is active.
     */
    realUsageCompaction() {
        if (this.overrides.realUsageCompaction !== undefined)
            return this.overrides.realUsageCompaction;
        const configured = current(this.host.config.realUsageCompaction);
        return typeof configured === 'boolean' ? configured : true;
    }
    /**
     * Whether quota and account model discovery run strictly through the official
     * `agy` CLI process (`agy -p /usage` & `agy models`) with zero OAuth token
     * extraction or direct Cloud Code PA HTTP calls.
     * @returns true when CLI-only quota mode is active.
     */
    cliOnlyQuota() {
        if (this.overrides.cliOnlyQuota !== undefined)
            return this.overrides.cliOnlyQuota;
        const configured = current(this.host.config.cliOnlyQuota);
        return typeof configured === 'boolean' ? configured : false;
    }
    /**
     * Proactive low-quota rotation threshold in percent (`0..50`).
     * Accounts whose active weekly or 5-hour window drops to or below this
     * percentage are rotated off when another healthier account can serve.
     * @returns threshold percent (`0` switches only on hard 0% exhaustion).
     */
    quotaSwitchThreshold() {
        return this.overrides.quotaSwitchThreshold
            ?? asQuotaSwitchThreshold(current(this.host.config.quotaSwitchThreshold))
            ?? DEFAULT_QUOTA_SWITCH_THRESHOLD;
    }
    /**
     * Whether background 7-day weekly quota warmup is active (`false` by default).
     * @returns true when automatic background warmup scans are enabled.
     */
    weeklyWarmup() {
        if (this.overrides.weeklyWarmup !== undefined)
            return this.overrides.weeklyWarmup;
        const configured = current(this.host.config.weeklyWarmup);
        return typeof configured === 'boolean' ? configured : false;
    }
    /**
     * Quota groups monitored by 7-day weekly quota warmup (`gemini`, `argon`, `claude`).
     * @returns normalized unique list of groups.
     */
    weeklyWarmupGroups() {
        if (this.overrides.weeklyWarmupGroups !== undefined)
            return [...this.overrides.weeklyWarmupGroups];
        const configured = asWeeklyWarmupGroups(current(this.host.config.weeklyWarmupGroups));
        return configured !== undefined ? configured : [...DEFAULT_WEEKLY_WARMUP_GROUPS];
    }
    /** Provider-level model allowlist; empty offers every advertised family. */
    providerVisible() {
        return accountVisibleModels(this.overrides.visibleModels ?? current(this.host.config.visibleModels));
    }
    /**
     * Model ids one account may serve.
     * @param accountId - account key, or undefined for the provider ceiling.
     * @returns the effective ids; empty means every advertised family.
     */
    effectiveVisible(accountId) {
        const provider = this.providerVisible();
        if (accountId === undefined)
            return provider;
        const layout = this.slots.get(accountId)?.layout;
        if (layout === undefined)
            return provider;
        return intersectVisible(provider, accountVisibleModels(layout.visibleModels));
    }
    /**
     * Whether an account may serve one family.
     * @param accountId - account key, or undefined for the provider ceiling.
     * @param model - family id.
     * @returns true when the provider and the account both offer it.
     */
    servesModel(accountId, model) {
        const provider = this.providerVisible();
        if (!isListedModel(model, provider))
            return false;
        if (accountId === undefined)
            return true;
        const layout = this.slots.get(accountId)?.layout;
        if (layout === undefined)
            return true;
        return isListedModel(model, accountVisibleModels(layout.visibleModels));
    }
    /**
     * Apply live runtime settings immediately and notify catalog observers.
     * @param patch - updated fields.
     * @returns updated status.
     */
    configure(patch) {
        const prevEngineMode = this.engineMode();
        const prevEffectiveCloak = this.effectivePromptCloak(prevEngineMode);
        const prevCliOnlyQuota = this.cliOnlyQuota();
        const prevWeeklyWarmup = this.weeklyWarmup();
        const next = { ...patch };
        if (next.visibleModels !== undefined)
            next.visibleModels = accountVisibleModels(next.visibleModels);
        let accounts = next.accounts;
        if (accounts !== undefined) {
            const declared = accounts;
            // Re-resolve through the layouts so auto-assigned ids and normalized
            // remarks are what gets stored, and the machine entry keeps `system`.
            accounts = buildLayouts({ home: this.host.config.home, accounts: declared }).map((layout, index) => accountProfileOf(layout, layout.system ? declared[index]?.displayName : undefined));
        }
        this.overrides = { ...this.overrides, ...next, ...accounts !== undefined ? { accounts } : {} };
        const nextEngineMode = this.engineMode();
        if (prevEngineMode !== nextEngineMode)
            this.applyEngineModeChange(nextEngineMode);
        const nextEffectiveCloak = this.effectivePromptCloak(nextEngineMode);
        if (prevEffectiveCloak !== nextEffectiveCloak)
            this.applyPromptCloakChange(nextEffectiveCloak);
        if (prevCliOnlyQuota !== this.cliOnlyQuota())
            this.quota.clear();
        const nextWeeklyWarmup = this.weeklyWarmup();
        if (prevWeeklyWarmup !== nextWeeklyWarmup || prevCliOnlyQuota !== this.cliOnlyQuota()) {
            this.syncAutoWarmupTimer();
            if (!prevWeeklyWarmup && nextWeeklyWarmup && !this.cliOnlyQuota()) {
                void this.runAutoWeeklyWarmupScan();
            }
        }
        if (next.accounts !== undefined)
            this.applyAccounts();
        if (next.visibleModels !== undefined)
            this.catalog.applyVisibility(this.providerVisible());
        if (next.contextWindow !== undefined || next.accounts !== undefined) {
            this.observedAgyWindows.clear();
            this.persistedAgyWindows.clear();
            const primaryPreflight = this.primaryPreflight();
            const primaryUnlocked = primaryPreflight !== undefined ? primaryPreflight.unlock.status === 'unlocked' : undefined;
            for (const slot of this.slots.values()) {
                if (!existsSync(slot.layout.geminiDir))
                    continue;
                const slotUnlocked = slot.preflight !== undefined ? slot.preflight.unlock.status === 'unlocked' : primaryUnlocked;
                const preset = this.effectiveSlotContextPreset(slot, slotUnlocked);
                if (preset === undefined)
                    continue;
                try {
                    prepareHome(slot.layout.geminiDir, slot.layout.homeDir, nextEngineMode, { contextWindow: preset });
                }
                catch {
                    // Best-effort sync; preflight will re-apply on next spawn.
                }
            }
        }
        this.notifyModelsChanged();
        return this.status();
    }
    notifyModelsChanged() {
        if (!this.disposed)
            this.host.onModelsChanged();
    }
    applyEngineModeChange(nextMode) {
        for (const conv of this.conversations.values()) {
            if (conv.engineMode !== undefined && conv.engineMode !== nextMode) {
                this.dropTurn(conv, 'Antigravity engine mode changed; restarting ACP session.');
                void this.resetSession(conv);
            }
        }
        for (const slot of this.slots.values()) {
            if (slot.process !== undefined || slot.starting !== undefined || (slot.engineMode !== undefined && slot.engineMode !== nextMode)) {
                this.stopSlotProcess(slot, 'Antigravity engine mode changed; restarting ACP front.');
            }
        }
    }
    applyPromptCloakChange(nextCloak) {
        for (const conv of this.conversations.values()) {
            if (conv.promptCloak !== undefined && conv.promptCloak !== nextCloak) {
                this.dropTurn(conv, 'Antigravity prompt cloaking changed; restarting ACP session.');
                void this.resetSession(conv);
            }
        }
    }
    stopSlotProcess(slot, reason) {
        slot.generation += 1;
        const proc = slot.process;
        const startingProc = slot.startingProcess;
        for (const conv of this.conversations.values()) {
            if (conv.accountId === slot.layout.id
                || (proc !== undefined && conv.process === proc)
                || (startingProc !== undefined && conv.process === startingProc)) {
                this.dropTurn(conv, reason);
                void this.resetSession(conv);
            }
        }
        slot.process = undefined;
        slot.startingProcess = undefined;
        slot.starting = undefined;
        slot.engineMode = undefined;
        slot.frontCwd = undefined;
        slot.state = 'idle';
        slot.error = undefined;
        if (proc !== undefined)
            void proc.stop();
        if (startingProc !== undefined && startingProc !== proc)
            void startingProc.stop();
    }
    applyAccounts() {
        const layouts = this.resolveLayouts(this.host.config);
        this.pool.sync(layouts);
        const live = new Set(layouts.map(layout => layout.id));
        for (const [id, slot] of [...this.slots]) {
            if (live.has(id))
                continue;
            this.cancelLogin(id);
            this.stopSlotProcess(slot, 'The account serving this conversation was removed.');
            for (const conv of this.conversations.values()) {
                if (conv.accountId !== id)
                    continue;
                conv.accountId = undefined;
            }
            this.slots.delete(id);
            this.health.delete(id);
        }
        let pinsChanged = false;
        for (const [sid, entry] of [...this.sessionAccountPins.entries()]) {
            if (!live.has(entry.accountId)) {
                this.sessionAccountPins.delete(sid);
                pinsChanged = true;
            }
        }
        if (pinsChanged)
            writeSessionAccountPins(this.sessionAccountsFile, this.sessionAccountPins);
        for (const layout of layouts) {
            const slot = this.slots.get(layout.id);
            if (slot === undefined) {
                this.slots.set(layout.id, newSlot(layout, this.platform));
                continue;
            }
            if (rebaseSlot(slot, layout, this.platform) && (slot.process !== undefined || slot.starting !== undefined)) {
                this.stopSlotProcess(slot, 'Account environment changed; restarting ACP front.');
            }
        }
        if (this.activeAccountId !== undefined && !this.slots.has(this.activeAccountId)) {
            const nextActive = layouts.find(l => l.system)?.id ?? layouts.find(l => l.enabled)?.id;
            this.activeAccountId = nextActive;
            if (nextActive !== undefined) {
                writeActiveAccountRecord(this.activeAccountFile, {
                    accountId: nextActive,
                    switchedAt: new Date().toISOString(),
                });
            }
        }
        else if (this.activeAccountId === undefined && this.platform === 'win32') {
            this.activeAccountId = this.resolveInitialActiveAccount(layouts);
        }
        this.quota.clear();
        this.recomputeUnionCatalog();
        void this.refreshAccountEmails();
    }
    noteQuotaHealth(slot, snapshot, observedModels) {
        if (snapshot.verificationRequired === true) {
            slot.verificationRequired = true;
            slot.verificationUrl = snapshot.verificationUrl ?? slot.verificationUrl;
        }
        else if (snapshot.status === 'ok') {
            slot.verificationRequired = false;
            slot.verificationUrl = undefined;
            slot.authError = undefined;
            this.health?.clearAuthError(slot.layout.id);
        }
        else if (snapshot.tosSuspended !== true
            && typeof snapshot.error === 'string'
            && isPermanentAuthErrorText(snapshot.error)) {
            slot.authError = snapshot.error;
            this.health?.recordAuthError(slot.layout.id, {
                ...(slot.email !== undefined ? { email: slot.email } : {}),
                error: snapshot.error,
            });
        }
        if (snapshot.tosSuspended === true) {
            this.health?.recordTosSuspended(slot.layout.id, {
                ...(slot.email !== undefined ? { email: slot.email } : {}),
                error: snapshot.error ?? 'Terms of Service suspension',
                ...(snapshot.tosAppealUrl !== undefined ? { appealUrl: snapshot.tosAppealUrl } : {}),
            });
        }
        else if (snapshot.status === 'ok') {
            const existingRec = this.health?.get(slot.layout.id);
            const sameIdentity = existingRec !== undefined && (slot.email === undefined
                || existingRec.email === undefined
                || slot.email.trim().toLowerCase() === existingRec.email.trim().toLowerCase());
            const knownTier = snapshot.subscriptionTier
                ?? slot.subscriptionTier
                ?? (sameIdentity && (existingRec?.lastTier === 'ULTRA' || existingRec?.lastTier === 'PRO' || existingRec?.lastTier === 'FREE' || existingRec?.lastTier === 'ENTERPRISE')
                    ? existingRec.lastTier
                    : undefined);
            if (knownTier !== undefined) {
                const models = observedModels !== undefined && observedModels.length > 0
                    ? observedModels
                    : (snapshot.availableModels !== undefined && snapshot.availableModels.length > 0
                        ? snapshot.availableModels
                        : slot.availableModels);
                const modelCount = models?.length ?? 0;
                const subName = snapshot.subscriptionName
                    ?? slot.subscriptionName
                    ?? (sameIdentity ? existingRec?.lastSubscriptionName : undefined);
                this.health?.observeSubscription(slot.layout.id, {
                    ...(slot.email !== undefined ? { email: slot.email } : {}),
                    tier: knownTier,
                    ...(subName !== undefined ? { subscriptionName: subName } : {}),
                    modelCount,
                    ...(models !== undefined && models.length > 0 ? { availableModels: models } : {}),
                    ...(snapshot.disabledModels !== undefined ? { disabledModels: snapshot.disabledModels } : {}),
                    ...(snapshot.argonSharedWithGemini !== undefined ? { argonSharedWithGemini: snapshot.argonSharedWithGemini } : {}),
                });
            }
        }
    }
    mergeSlotOrchestrators(slot, baseModels, disabledModels) {
        const merged = baseModels.map(m => ({ ...m }));
        const baseIds = new Set(merged.map(m => m.id));
        const healthRec = this.health?.get(slot.layout.id);
        const sameIdentity = healthRec !== undefined && (slot.email === undefined
            || healthRec.email === undefined
            || slot.email.trim().toLowerCase() === healthRec.email.trim().toLowerCase());
        const candidates = slot.acpModels
            ?? (sameIdentity ? healthRec?.lastAvailableModels : undefined)
            ?? [];
        const extras = [];
        for (const item of candidates) {
            if (!/orchestrator/i.test(item.id) || baseIds.has(item.id))
                continue;
            if (!orchestratorAllowedByBase(item.id, baseIds, disabledModels))
                continue;
            baseIds.add(item.id);
            extras.push({ id: item.id, name: item.name });
        }
        if (extras.length === 0)
            return merged;
        let insertAt = -1;
        for (let i = 0; i < merged.length; i += 1) {
            if (merged[i].id.toLowerCase().startsWith('gemini-4-'))
                insertAt = i + 1;
        }
        if (insertAt >= 0)
            merged.splice(insertAt, 0, ...extras);
        else
            merged.push(...extras);
        return merged;
    }
    applyQuotaToSlot(slot, snapshot) {
        slot.authError = undefined;
        if (snapshot.subscriptionTier !== undefined)
            slot.subscriptionTier = snapshot.subscriptionTier;
        if (snapshot.subscriptionName !== undefined)
            slot.subscriptionName = snapshot.subscriptionName;
        if (slot.subscriptionTier === undefined) {
            const existingRec = this.health?.get(slot.layout.id);
            const sameIdentity = existingRec !== undefined && (slot.email === undefined
                || existingRec.email === undefined
                || slot.email.trim().toLowerCase() === existingRec.email.trim().toLowerCase());
            if (sameIdentity && (existingRec?.lastTier === 'ULTRA' || existingRec?.lastTier === 'PRO' || existingRec?.lastTier === 'FREE' || existingRec?.lastTier === 'ENTERPRISE')) {
                slot.subscriptionTier = existingRec.lastTier;
                if (slot.subscriptionName === undefined && existingRec.lastSubscriptionName !== undefined) {
                    slot.subscriptionName = existingRec.lastSubscriptionName;
                }
            }
        }
        if (snapshot.disabledModels !== undefined)
            slot.disabledModels = [...snapshot.disabledModels];
        if (snapshot.argonSharedWithGemini !== undefined)
            slot.argonSharedWithGemini = snapshot.argonSharedWithGemini;
        if (snapshot.projectId !== undefined)
            slot.projectId = snapshot.projectId;
        if (snapshot.consumerTrack !== undefined)
            slot.consumerTrack = snapshot.consumerTrack;
        if (snapshot.rawModelIds !== undefined)
            slot.rawModelIds = [...snapshot.rawModelIds];
        if (snapshot.effortsByModel !== undefined)
            slot.effortsByModel = { ...snapshot.effortsByModel };
        if (snapshot.maxTokensByModel !== undefined)
            slot.maxTokensByModel = { ...snapshot.maxTokensByModel };
        let mergedModels;
        if (snapshot.availableModels !== undefined && snapshot.availableModels.length > 0) {
            mergedModels = this.mergeSlotOrchestrators(slot, snapshot.availableModels, snapshot.disabledModels ?? []);
            slot.availableModels = mergedModels;
        }
        this.noteQuotaHealth(slot, snapshot, mergedModels);
        const now = Date.now();
        const snapshotAt = Date.parse(snapshot.updatedAt);
        for (const group of snapshot.groups) {
            const kind = groupKindOf(group);
            const key = kind === 'argon'
                ? 'argon'
                : (kind === 'claude' ? 'claude' : 'gemini');
            const blocked = blockingExhaustedBucket(group, now, QUOTA_EXHAUSTED_FRACTION);
            if (blocked !== undefined) {
                const windowTag = blocked.kind === 'weekly' ? 'weekly' : (blocked.bucket.window || '5h');
                const reason = `${group.name || key} ${windowTag} quota exhausted`;
                const hasReset = blocked.bucket.resetTime.trim().length > 0;
                if (hasReset || this.pool.cooldownMs(slot.layout.id, key, now) === 0) {
                    this.pool.exhaustFor(slot.layout.id, key, hasReset ? blocked.bucket.resetTime : undefined, reason);
                }
                if (key === 'claude' && (hasReset || this.pool.cooldownMs(slot.layout.id, 'gpt-oss', now) === 0)) {
                    this.pool.exhaustFor(slot.layout.id, 'gpt-oss', hasReset ? blocked.bucket.resetTime : undefined, reason);
                }
            }
            else {
                const existingReason = this.pool.cooldownReason(slot.layout.id, key, now);
                const setAt = this.pool.cooldownSetAt(slot.layout.id, key, now);
                const fresherThanPark = !Number.isFinite(snapshotAt) || setAt === undefined || snapshotAt > setAt;
                if (fresherThanPark && existingReason !== undefined && existingReason.endsWith('quota exhausted')) {
                    this.pool.clear(slot.layout.id, key);
                    if (key === 'claude')
                        this.pool.clear(slot.layout.id, 'gpt-oss');
                    if (key === 'gemini' && (slot.subscriptionTier === 'ULTRA' || slot.argonSharedWithGemini === true)) {
                        const argonReason = this.pool.cooldownReason(slot.layout.id, 'argon', now);
                        const argonSetAt = this.pool.cooldownSetAt(slot.layout.id, 'argon', now);
                        if (argonReason !== undefined && argonReason.endsWith('quota exhausted') && (!Number.isFinite(snapshotAt) || argonSetAt === undefined || snapshotAt > argonSetAt)) {
                            this.pool.clear(slot.layout.id, 'argon');
                        }
                    }
                }
            }
        }
        if (this.recomputeUnionCatalog())
            this.notifyModelsChanged();
    }
    recomputeUnionCatalog() {
        const inventories = [];
        const effortsByModel = {};
        const maxTokensByModel = {};
        for (const slot of this.slots.values()) {
            if (!slot.layout.enabled)
                continue;
            if (slot.availableModels === undefined || slot.availableModels.length === 0)
                continue;
            inventories.push(slot.availableModels);
            for (const [id, efforts] of Object.entries(slot.effortsByModel ?? {})) {
                if (effortsByModel[id] === undefined || efforts.length > effortsByModel[id].length) {
                    effortsByModel[id] = [...efforts];
                }
            }
            for (const [id, maxTokens] of Object.entries(slot.maxTokensByModel ?? {})) {
                maxTokensByModel[id] = Math.max(maxTokensByModel[id] ?? 0, maxTokens);
            }
        }
        if (inventories.length === 0)
            return false;
        return this.catalog.mergeAccountInventories(inventories, effortsByModel, maxTokensByModel, this.providerVisible());
    }
    observeSlotCatalog(slot, options, available, meta) {
        const acpTier = parseAcpTierMeta(meta);
        if (acpTier !== undefined) {
            slot.subscriptionTier = acpTier.subscriptionTier;
            slot.subscriptionName = acpTier.subscriptionName;
            this.quota.updateSubscription(slot.layout.id, acpTier.subscriptionTier, acpTier.subscriptionName);
        }
        const modelOption = options?.find(o => o.id === 'model' || o.category === 'model');
        if (modelOption?.options !== undefined && modelOption.options.length > 0) {
            const observed = modelOption.options.map(o => ({ id: o.value, name: o.name ?? o.value }));
            slot.acpModels = observed.map(m => ({ ...m }));
            slot.availableModels = observed;
            if (available !== undefined && available.length > 0) {
                const map = { ...(slot.effortsByModel ?? {}) };
                for (const model of slot.availableModels) {
                    const offered = EFFORTS.filter(e => available.some(a => a.modelId === `${model.id}-${e}`));
                    map[model.id] = [...offered];
                }
                slot.effortsByModel = map;
            }
            if (slot.subscriptionTier !== undefined && this.health !== undefined) {
                this.health.observeSubscription(slot.layout.id, {
                    ...(slot.email !== undefined ? { email: slot.email } : {}),
                    tier: slot.subscriptionTier,
                    ...(slot.subscriptionName !== undefined ? { subscriptionName: slot.subscriptionName } : {}),
                    modelCount: observed.length,
                    availableModels: observed,
                    ...(slot.disabledModels !== undefined ? { disabledModels: slot.disabledModels } : {}),
                    ...(slot.argonSharedWithGemini !== undefined ? { argonSharedWithGemini: slot.argonSharedWithGemini } : {}),
                });
            }
            if (this.recomputeUnionCatalog()) {
                this.notifyModelsChanged();
            }
            return;
        }
        else if (acpTier !== undefined && this.health !== undefined) {
            const models = slot.availableModels ?? [];
            this.health.observeSubscription(slot.layout.id, {
                ...(slot.email !== undefined ? { email: slot.email } : {}),
                tier: acpTier.subscriptionTier,
                subscriptionName: acpTier.subscriptionName,
                modelCount: models.length,
                ...(models.length > 0 ? { availableModels: models } : {}),
                ...(slot.disabledModels !== undefined ? { disabledModels: slot.disabledModels } : {}),
                ...(slot.argonSharedWithGemini !== undefined ? { argonSharedWithGemini: slot.argonSharedWithGemini } : {}),
            });
        }
        if (this.catalog.observe(options, available, this.providerVisible())) {
            this.notifyModelsChanged();
        }
    }
    /**
     * Read the stored email, refresh-token presence, and upstream Cloud Code
     * tier/catalog/quota of configured accounts.
     * @param fetchQuota - when true, also inspect active accounts' quota.
     */
    async refreshAccountEmails(fetchQuota = false) {
        if (this.disposed)
            return;
        if (this.logins.size > 0)
            this.invalidateWinCredCache();
        const epoch = this.identityEpoch;
        await Promise.all([...this.slots.values()].map(async (slot) => {
            if (this.disposed)
                return;
            const credOpts = this.credentialOptionsFor(slot);
            const identity = await readAccountIdentity(slot.layout, this.runCmd, this.platform, credOpts).catch(() => ({
                email: undefined,
                hasRefreshToken: false,
                raw: undefined,
                authChannel: undefined,
                dualChannel: false,
            }));
            if (this.disposed || this.identityEpoch !== epoch)
                return;
            slot.email = identity.email;
            slot.hasRefreshToken = identity.hasRefreshToken;
            slot.authChannel = identity.authChannel;
            slot.dualChannel = identity.dualChannel;
            // Auto-heal stale `authError` records when the slot's local token file has
            // already been refreshed cleanly (either written after `authErrorAt` or
            // holding a currently valid future `access_token` expiry alongside a refresh_token).
            const healthRec = this.health.get(slot.layout.id);
            if (healthRec?.authError !== undefined) {
                const tokenState = latestSlotTokenState(slot.layout);
                const errAtMs = healthRec.authErrorAt !== undefined ? Date.parse(healthRec.authErrorAt) : NaN;
                const refreshedAfterErr = tokenState !== undefined
                    && tokenState.hasRefreshToken
                    && ((Number.isFinite(errAtMs) && tokenState.mtimeMs > errAtMs + 1_000)
                        || (tokenState.expiryMs !== undefined && tokenState.expiryMs > Date.now() + 60_000));
                if (refreshedAfterErr) {
                    slot.authError = undefined;
                    this.health.clearAuthError(slot.layout.id);
                }
            }
            // Anti-risk hygiene: never auto-probe disabled or ToS-suspended accounts in the background.
            // Only fetch Cloud Code quota when explicitly requested (`fetchQuota = true`) for active accounts;
            // QuotaReader's TTL + error-backoff cache ensures rapid polls (e.g. during sign-in) incur zero upstream storm.
            const isSuspended = this.health.get(slot.layout.id)?.tosSuspended === true;
            if (fetchQuota && slot.layout.enabled && !isSuspended && identity.email !== undefined && identity.email.length > 0) {
                const snap = await this.quota.readFor(slot.layout.id, slot.env, false, slot.layout, credOpts).catch(() => undefined);
                if (this.disposed || this.identityEpoch !== epoch)
                    return;
                if (snap !== undefined) {
                    if (snap.status === 'ok')
                        this.applyQuotaToSlot(slot, snap);
                    else
                        this.noteQuotaHealth(slot, snap);
                }
            }
        }));
    }
    primaryPreflight() {
        for (const slot of this.slots.values())
            if (slot.preflight !== undefined)
                return slot.preflight;
        return undefined;
    }
    overallState() {
        const states = [...this.slots.values()].map(slot => slot.state);
        if (states.includes('ready'))
            return 'ready';
        if (states.includes('starting'))
            return 'starting';
        if (states.includes('error'))
            return 'error';
        return 'idle';
    }
    /**
     * Current status for diagnostics surfaces.
     * @returns the status snapshot.
     */
    status() {
        const preflight = this.primaryPreflight();
        const sessionHealth = this.collectSessionHealth();
        const sessionAccounts = this.collectSessionAccounts();
        const pinnedSessions = this.collectPinnedSessions();
        return {
            provider: this.host.config.provider,
            displayName: this.displayName(),
            modelDisplayNames: this.modelDisplayNames(),
            state: this.overallState(),
            ...this.lastError !== undefined ? { error: this.lastError } : {},
            ...preflight !== undefined ? {
                binary: preflight.binary,
                version: preflight.version,
                home: preflight.home,
                unlock: preflight.unlock,
            } : {},
            contextWindow: this.contextWindow(),
            configuredContextWindow: this.configuredContextWindow(),
            defaultEffort: this.defaultEffort(),
            longDecodeContinuations: this.longDecodeContinuations(),
            degradeAction: this.degradeAction(),
            engineMode: this.engineMode(),
            promptCloak: this.promptCloak(),
            realUsageCompaction: this.realUsageCompaction(),
            cliOnlyQuota: this.cliOnlyQuota(),
            quotaSwitchThreshold: this.quotaSwitchThreshold(),
            weeklyWarmup: this.weeklyWarmup(),
            weeklyWarmupGroups: this.weeklyWarmupGroups(),
            usageStatsSupported: true,
            models: this.catalog.list().map(m => ({ ...m })),
            availableModels: this.catalog.availableModels().map(m => ({ ...m })),
            visibleModels: this.providerVisible(),
            efforts: [...this.catalog.effortList()],
            liveSessions: [...this.conversations.values()].filter(c => c.sessionId !== undefined).length,
            activeTurns: [...this.conversations.values()].filter(c => c.turn !== undefined && !c.turn.finished).length,
            accounts: this.accounts(),
            platform: this.platform,
            multiAccountMode: 'concurrent',
            ...this.activeAccountId !== undefined ? { activeAccountId: this.activeAccountId } : {},
            ...Object.keys(sessionAccounts).length > 0 ? { sessionAccounts } : {},
            ...Object.keys(pinnedSessions).length > 0 ? { pinnedSessions } : {},
            ...this.lastAccount !== undefined ? { lastAccount: this.lastAccount } : {},
            ...this.lastTurn !== undefined ? { lastTurn: this.lastTurn } : {},
            ...Object.keys(sessionHealth).length > 0 ? { sessionHealth } : {},
        };
    }
    collectSessionAccounts() {
        const out = {};
        // Explicit pins seed idle sessions, while a live main conversation's actual
        // serving account always wins (e.g. mid-turn failover off an exhausted pin).
        for (const [sid, entry] of this.sessionAccountPins.entries()) {
            if (this.slots.has(entry.accountId))
                out[sid] = entry.accountId;
        }
        for (const conv of this.conversations.values()) {
            if (conv.purpose === MAIN_PURPOSE && conv.dshSessionId !== undefined && conv.accountId !== undefined && this.slots.has(conv.accountId)) {
                out[conv.dshSessionId] = conv.accountId;
            }
        }
        return out;
    }
    collectPinnedSessions() {
        const out = {};
        for (const [sid, entry] of this.sessionAccountPins.entries()) {
            if (this.slots.has(entry.accountId))
                out[sid] = entry.accountId;
        }
        return out;
    }
    /**
     * Read the live shadow-degradation health snapshot of one DSH session.
     * @param dshSessionId - DSH session id.
     * @returns health status when recorded, otherwise `undefined`.
     */
    sessionHealthFor(dshSessionId) {
        return this.collectSessionHealth()[dshSessionId];
    }
    collectSessionHealth() {
        const out = {};
        for (const conv of this.conversations.values()) {
            if (conv.purpose !== MAIN_PURPOSE || conv.dshSessionId === undefined || conv.sessionId === undefined)
                continue;
            const health = conv.health.snapshot(conv.model ?? '');
            if (health === undefined)
                continue;
            out[conv.dshSessionId] = { sessionId: conv.dshSessionId, acpSessionId: conv.sessionId, ...health };
        }
        return out;
    }
    /**
     * Plan quota of one account, read through that account's own credential store.
     * @param accountId - account to read; defaults to the account that served the last step.
     * @param force - bypass the cache.
     * @returns the quota snapshot.
     */
    async quotaFor(accountId, force = false) {
        const id = accountId ?? this.lastAccount ?? this.activeAccountId ?? SYSTEM_ACCOUNT_ID;
        const slot = this.slots.get(id);
        if (this.binary === undefined) {
            const target = slot ?? this.slots.get(SYSTEM_ACCOUNT_ID) ?? [...this.slots.values()][0];
            if (target !== undefined)
                await this.runPreflightSlot(target).catch(() => undefined);
        }
        if (slot === undefined)
            return this.quota.read(force);
        if (!slot.layout.system && this.platform === 'darwin')
            await unlockAccountKeychain(slot.layout, this.host.runCommand);
        const credOpts = this.credentialOptionsFor(slot);
        const snapshot = await this.quota.readFor(id, slot.env, force, slot.layout, credOpts);
        if (snapshot.status === 'ok')
            this.applyQuotaToSlot(slot, snapshot);
        else
            this.noteQuotaHealth(slot, snapshot);
        const effective = snapshot.status === 'ok'
            ? this.withSlotEntitlements(id, slot.availableModels !== undefined && slot.availableModels.length > 0
                ? { ...snapshot, availableModels: slot.availableModels.map(m => ({ ...m })) }
                : snapshot)
            : snapshot;
        return this.decorateQuotaHealth(id, effective);
    }
    decorateQuotaHealth(accountId, snapshot) {
        const slot = this.slots.get(accountId);
        const rec = this.health.get(accountId);
        const downgradeAlert = rec?.downgradeAlert !== undefined && rec.downgradeAlert.acknowledged !== true
            ? rec.downgradeAlert
            : undefined;
        return {
            ...snapshot,
            ...(slot?.verificationRequired === true ? {
                verificationRequired: true,
                ...(slot.verificationUrl !== undefined ? { verificationUrl: slot.verificationUrl } : {}),
            } : {}),
            ...(rec?.tosSuspended === true ? {
                tosSuspended: true,
                tosAppealUrl: rec.tosAppealUrl ?? DEFAULT_TOS_APPEAL_URL,
            } : {}),
            ...(downgradeAlert !== undefined ? { downgradeAlert } : {}),
        };
    }
    /**
     * Plan quota of the account that serves one model right now.
     *
     * A surface that reads "the account that served the last step" hands a model
     * another account's numbers: a Pro account that just ran a Flash turn lends
     * its untouched Gemini window to Argon, which that plan cannot spend at all.
     * Resolving the account with the scheduler's own rule keeps the number and
     * the model on one subscription, and the echoed `model` lets a caller drop an
     * answer that arrived after the user switched models.
     * @param model - model asked about.
     * @param force - bypass the cache.
     * @param sessionId - DSH session whose bound account should be preferred, so
     * the number belongs to the account this conversation actually spends.
     * @returns the snapshot plus the resolved account and the governing windows.
     */
    async quotaForModel(model, force = false, sessionId) {
        const layout = this.accountForModel(model, sessionId);
        if (layout === undefined) {
            const snapshot = await this.quota.read(force);
            return { ...snapshot, model, focus: resolveModelQuota(snapshot, model) };
        }
        const snapshot = this.withSlotEntitlements(layout.id, await this.quotaFor(layout.id, force));
        return {
            ...snapshot,
            accountId: layout.id,
            accountLabel: this.accountLabel(layout),
            model,
            focus: resolveModelQuota(snapshot, model),
        };
    }
    /**
     * Local-first, read-only per-account and per-model token usage analytics
     * plus equivalent official API USD reference estimates. Reads only local
     * SQLite conversation databases and an incremental ledger; never makes
     * external network requests or reads OAuth credentials.
     * @param request - optional account, time range, grouping, and refresh controls.
     * @returns aggregated usage analytics snapshot.
     */
    usageStats(request) {
        const sources = [...this.slots.values()].map(slot => ({
            accountId: slot.layout.id,
            label: this.accountLabel(slot.layout),
            ...(slot.email !== undefined ? { email: slot.email } : {}),
            system: slot.layout.system,
            appDir: slot.layout.appDir,
            geminiDir: slot.layout.geminiDir,
            homeDir: slot.layout.homeDir,
        }));
        return this.usageLedger.query(sources, request, this.modelDisplayNames());
    }
    /**
     * Fold the entitlements the ACP front already reported into a CLI-read
     * snapshot, which carries windows only. Without this a Pro account whose
     * Argon is disabled upstream would look merely unlisted instead of denied.
     * @param accountId - account the snapshot belongs to.
     * @param snapshot - windows read through the account's credential store.
     * @returns the snapshot with the account's known entitlements filled in.
     */
    withSlotEntitlements(accountId, snapshot) {
        const slot = this.slots.get(accountId);
        if (slot === undefined)
            return snapshot;
        const merged = { ...snapshot };
        const healthRec = this.health.get(accountId);
        const sameIdentity = healthRec !== undefined && (slot.email === undefined
            || healthRec.email === undefined
            || slot.email.trim().toLowerCase() === healthRec.email.trim().toLowerCase());
        const fallbackTier = sameIdentity
            && (healthRec?.lastTier === 'ULTRA' || healthRec?.lastTier === 'PRO' || healthRec?.lastTier === 'FREE' || healthRec?.lastTier === 'ENTERPRISE')
            ? healthRec.lastTier
            : undefined;
        const fallbackName = sameIdentity ? healthRec?.lastSubscriptionName : undefined;
        if ((merged.availableModels === undefined || merged.availableModels.length === 0)
            && slot.availableModels !== undefined && slot.availableModels.length > 0) {
            merged.availableModels = slot.availableModels;
        }
        if (merged.disabledModels === undefined && slot.disabledModels !== undefined)
            merged.disabledModels = [...slot.disabledModels];
        if (merged.subscriptionTier === undefined) {
            const resolvedTier = slot.subscriptionTier ?? fallbackTier;
            if (resolvedTier !== undefined)
                merged.subscriptionTier = resolvedTier;
        }
        if (merged.subscriptionName === undefined) {
            const resolvedName = slot.subscriptionName ?? fallbackName;
            if (resolvedName !== undefined)
                merged.subscriptionName = resolvedName;
        }
        if (merged.argonSharedWithGemini === undefined && (slot.argonSharedWithGemini === true || merged.subscriptionTier === 'ULTRA'))
            merged.argonSharedWithGemini = true;
        return merged;
    }
    /**
     * Account the scheduler would spend one model on, without reserving anything.
     * Preference order: an account that does not deny the model, then the
     * scheduler's own pick, then the best owner of the family when every
     * candidate is parked (its exhausted window is exactly what a person wants to
     * see), then any enabled account of the family.
     * @param model - model asked about.
     * @param sessionId - DSH session that owns the conversation being described.
     * @returns the account layout, or undefined when no account serves the model.
     */
    liveMainConversationAccount(sessionId) {
        if (sessionId === undefined || sessionId.length === 0)
            return undefined;
        for (const conv of this.conversations.values()) {
            if (conv.dshSessionId === sessionId && conv.purpose === MAIN_PURPOSE && conv.accountId !== undefined && this.slots.has(conv.accountId)) {
                return conv.accountId;
            }
        }
        return undefined;
    }
    accountForModel(model, sessionId) {
        // Explicit per-session pin owns this conversation's quota pill so the user
        // sees that exact account's numbers (and truthful entitlement notice if the
        // pinned account does not offer the currently chosen model), UNLESS the live
        // conversation has already failed over to a different serving account.
        const liveAccountId = this.liveMainConversationAccount(sessionId);
        const pinnedId = sessionId !== undefined ? this.sessionAccountPins.get(sessionId)?.accountId : undefined;
        if (pinnedId !== undefined && (liveAccountId === undefined || liveAccountId === pinnedId)) {
            const pinnedSlot = this.slots.get(pinnedId);
            if (pinnedSlot !== undefined)
                return pinnedSlot.layout;
        }
        const family = familyForModel(model);
        const now = Date.now();
        // The session that already ran keeps its account, so the number belongs to
        // the subscription this conversation actually spends; a fresh conversation
        // follows the global default (when set) or the pool's own pick.
        const sticky = this.sessionAccount(sessionId) ?? this.activeAccountId ?? this.lastAccount;
        // Attribution first: an account whose own announced catalog omits the model
        // cannot spend it, even before any other account has announced it — the
        // state right after a restart, or before the first warm-up. Scheduling stays
        // as tolerant as before; only what the pill reports is resolved here.
        const undenying = this.chooseAccountForModel(family, model, sticky, now, {
            extraAccept: layout => !this.accountDeniesModel(layout.id, model),
        });
        if (undenying !== undefined)
            return undenying;
        const ready = this.chooseAccountForModel(family, model, sticky, now);
        if (ready !== undefined)
            return ready;
        const parked = this.pool.choose(family, sticky, now);
        if (parked !== undefined)
            return parked;
        return this.pool.list().find(layout => layout.enabled && this.servesModel(layout.id, model));
    }
    /**
     * Account bound to the main conversation of one DSH session (live conversation
     * binding first so active failovers are never masked, then explicit pin, then
     * persisted session index).
     * @param sessionId - DSH session id.
     * @returns the account key, or undefined when unbound.
     */
    sessionAccount(sessionId) {
        if (sessionId === undefined || sessionId.length === 0)
            return undefined;
        const live = this.liveMainConversationAccount(sessionId);
        if (live !== undefined)
            return live;
        const pinned = this.sessionAccountPins.get(sessionId)?.accountId;
        if (pinned !== undefined && this.slots.has(pinned))
            return pinned;
        const persisted = this.sessions.get(sessionId)?.accountId;
        if (persisted !== undefined && this.slots.has(persisted))
            return persisted;
        return undefined;
    }
    /**
     * Whether one account's own report rules out a model: it is in the announced
     * catalogue without the model, or upstream marked it disabled.
     * @param accountId - account key.
     * @param model - model asked about.
     * @returns true when the account positively cannot serve the model.
     */
    accountDeniesModel(accountId, model) {
        const slot = this.slots.get(accountId);
        if (slot === undefined)
            return false;
        return slotDeniesModel(slot, model);
    }
    /**
     * Human-readable attribution of one account: remark, then address, then key.
     * @param layout - account layout.
     * @returns the label a surface can show beside a quota number.
     */
    accountLabel(layout) {
        const remark = layout.label.trim();
        if (remark.length > 0)
            return remark;
        const email = this.slots.get(layout.id)?.email;
        if (email !== undefined && email.length > 0)
            return email;
        return layout.id;
    }
    /**
     * Every configured account with its live process state, cooldowns, and sign-in.
     * @returns one row per account in configured order.
     */
    accounts() {
        const sessions = new Map();
        for (const conv of this.conversations.values()) {
            if (conv.sessionId === undefined || conv.accountId === undefined)
                continue;
            sessions.set(conv.accountId, (sessions.get(conv.accountId) ?? 0) + 1);
        }
        return this.pool.list().map((layout) => {
            const slot = this.slots.get(layout.id);
            const ownAllow = accountVisibleModels(layout.visibleModels);
            const healthRec = this.health.get(layout.id);
            const sameHealthIdentity = healthRec !== undefined && (slot?.email === undefined
                || healthRec.email === undefined
                || slot.email.trim().toLowerCase() === healthRec.email.trim().toLowerCase());
            const cachedTier = sameHealthIdentity
                && (healthRec?.lastTier === 'ULTRA' || healthRec?.lastTier === 'PRO' || healthRec?.lastTier === 'FREE' || healthRec?.lastTier === 'ENTERPRISE')
                ? healthRec.lastTier
                : undefined;
            const subscriptionTier = slot?.subscriptionTier ?? cachedTier;
            const subscriptionName = slot?.subscriptionName ?? (sameHealthIdentity ? healthRec?.lastSubscriptionName : undefined);
            const observedModels = slot?.availableModels
                ?? (sameHealthIdentity && healthRec?.lastAvailableModels !== undefined && healthRec.lastAvailableModels.length > 0
                    ? healthRec.lastAvailableModels
                    : undefined);
            const disabledModels = slot?.disabledModels
                ?? (sameHealthIdentity ? healthRec?.lastDisabledModels : undefined);
            const argonSharedWithGemini = slot?.argonSharedWithGemini
                ?? (sameHealthIdentity ? healthRec?.lastArgonSharedWithGemini : undefined);
            const authError = slot?.authError
                ?? (sameHealthIdentity ? healthRec?.authError : undefined);
            const slotCatalog = observedModels ?? this.catalog.availableModels().map(m => ({ id: m.id, name: m.name }));
            const accountAvailable = slotCatalog.map(m => ({
                id: m.id,
                name: m.name,
                enabled: isListedModel(m.id, ownAllow),
            }));
            const activeFlag = this.activeAccountId !== undefined
                ? layout.id === this.activeAccountId
                : undefined;
            const cachedQuota = this.quota.peekFor(layout.id);
            let quotaSummary;
            if (cachedQuota?.status === 'ok' && cachedQuota.groups.length > 0) {
                const summaryNow = Date.now();
                const pickWeekly = (kind) => {
                    const g = cachedQuota.groups.find(entry => groupKindOf(entry) === kind);
                    if (g === undefined)
                        return undefined;
                    const b = g.buckets.find(item => isWeeklyBucket(item) && !item.disabled) ?? g.buckets.find(item => !item.disabled);
                    return b !== undefined && Number.isFinite(b.remainingFraction) ? b.remainingFraction : undefined;
                };
                const pickShort = (kind) => {
                    const g = cachedQuota.groups.find(entry => groupKindOf(entry) === kind);
                    if (g === undefined)
                        return undefined;
                    const b = g.buckets.find(item => isShortBucket(item) && isBucketActive(item, summaryNow));
                    return b !== undefined && Number.isFinite(b.remainingFraction) ? b.remainingFraction : undefined;
                };
                const gemini = pickWeekly('gemini');
                const claude = pickWeekly('claude');
                const argon = pickWeekly('argon');
                const geminiShort = pickShort('gemini');
                const claudeShort = pickShort('claude');
                const argonShort = pickShort('argon');
                const primary = gemini ?? claude ?? argon;
                if (primary !== undefined || gemini !== undefined || claude !== undefined || argon !== undefined) {
                    quotaSummary = {
                        ...(gemini !== undefined ? { gemini } : {}),
                        ...(claude !== undefined ? { claude } : {}),
                        ...(argon !== undefined ? { argon } : {}),
                        ...(primary !== undefined ? { primary } : {}),
                        ...(geminiShort !== undefined ? { geminiShort } : {}),
                        ...(claudeShort !== undefined ? { claudeShort } : {}),
                        ...(argonShort !== undefined ? { argonShort } : {}),
                    };
                }
            }
            const resolvedEmail = slot?.email ?? healthRec?.email ?? undefined;
            const canWarm = layout.enabled
                && typeof resolvedEmail === 'string'
                && resolvedEmail.length > 0
                && slot?.verificationRequired !== true
                && healthRec?.tosSuspended !== true
                && authError === undefined;
            const weeklyWarmupPending = canWarm
                ? pendingWeeklyWarmupFamilies(cachedQuota, this.weeklyWarmupGroups())
                : [];
            const lastWarmedAt = this.warmupHistory.lastWarmedAt(layout.id);
            return {
                id: layout.id,
                label: layout.label,
                system: layout.system,
                enabled: layout.enabled,
                root: layout.root,
                home: layout.declaredHome,
                env: { ...layout.env },
                homeDir: layout.homeDir,
                geminiDir: layout.geminiDir,
                state: slot?.state ?? 'idle',
                error: slot?.error ?? undefined,
                cooldowns: this.pool.cooldowns(layout.id),
                sessions: sessions.get(layout.id) ?? 0,
                email: resolvedEmail,
                ...(activeFlag !== undefined ? { active: activeFlag } : {}),
                ...(slot?.hasRefreshToken === true ? { hasRefreshToken: true } : {}),
                ...(slot?.authChannel !== undefined ? { authChannel: slot.authChannel } : {}),
                ...(slot?.dualChannel === true ? { dualChannel: true } : {}),
                ...(quotaSummary !== undefined ? { quotaSummary } : {}),
                ...(weeklyWarmupPending.length > 0 ? { weeklyWarmupPending } : {}),
                ...(lastWarmedAt !== undefined ? { lastWarmedAt } : {}),
                ...(slot?.verificationRequired === true ? {
                    verificationRequired: true,
                    ...(slot.verificationUrl !== undefined ? { verificationUrl: slot.verificationUrl } : {}),
                } : {}),
                ...(healthRec?.tosSuspended === true ? {
                    tosSuspended: true,
                    ...(healthRec.tosSuspendedAt !== undefined ? { tosSuspendedAt: healthRec.tosSuspendedAt } : {}),
                    tosAppealUrl: healthRec.tosAppealUrl ?? DEFAULT_TOS_APPEAL_URL,
                    ...(healthRec.tosError !== undefined ? { tosError: healthRec.tosError } : {}),
                } : {}),
                ...(healthRec?.downgradeAlert !== undefined && healthRec.downgradeAlert.acknowledged !== true
                    ? { downgradeAlert: healthRec.downgradeAlert }
                    : {}),
                ...(healthRec !== undefined && healthRec.tierHistory.length > 0
                    ? { tierHistory: healthRec.tierHistory }
                    : {}),
                ...(subscriptionTier !== undefined ? { subscriptionTier } : {}),
                ...(subscriptionName !== undefined ? { subscriptionName } : {}),
                availableModels: accountAvailable,
                entitledModels: observedModels !== undefined ? observedModels.map(m => ({ id: m.id, name: m.name })) : [],
                ...(disabledModels !== undefined && disabledModels.length > 0 ? { disabledModels: [...disabledModels] } : {}),
                ...(argonSharedWithGemini === true ? { argonSharedWithGemini: true } : {}),
                ...(authError !== undefined ? { authError } : {}),
                contextWindow: layout.contextWindow,
                visibleModels: [...layout.visibleModels],
                priority: layout.priority,
                weight: layout.weight,
                proxyUrl: proxyUrlFromEnv(layout.env),
                usage: {
                    inputTokens: slot?.usage.inputTokens ?? 0,
                    outputTokens: slot?.usage.outputTokens ?? 0,
                    totalTokens: slot?.usage.totalTokens ?? 0,
                },
            };
        });
    }
    /**
     * Run preflight and start one account's ACP front.
     * @param accountId - account to start; defaults to the first enabled one.
     * @returns the running process.
     */
    async ensureReady(accountId) {
        if (this.disposed)
            throw new LlmError(labeled('TRANSPORT', 'Antigravity provider was disposed'), 'TRANSPORT');
        const slot = accountId !== undefined ? this.slotFor(accountId) : this.defaultSlot();
        return this.ensureSlotReady(slot);
    }
    slotFor(accountId) {
        const slot = this.slots.get(accountId);
        if (slot === undefined)
            throw new LlmError(labeled('UNKNOWN_MODEL', `Unknown Antigravity account "${accountId}"`), 'UNKNOWN_MODEL');
        return slot;
    }
    defaultSlot() {
        for (const slot of this.slots.values())
            if (slot.layout.enabled)
                return slot;
        throw new LlmError(labeled('AUTH', 'No enabled Antigravity account is configured'), 'AUTH');
    }
    slotHasLiveSessions(proc) {
        for (const conv of this.conversations.values()) {
            if (conv.process !== proc)
                continue;
            if (conv.sessionId !== undefined || (conv.turn !== undefined && !conv.turn.finished))
                return true;
        }
        return false;
    }
    launchSlotStart(slot, preferredCwd) {
        if (slot.starting !== undefined)
            return slot.starting;
        const tracked = this.startSlot(slot, preferredCwd).finally(() => {
            if (slot.starting === tracked)
                slot.starting = undefined;
        });
        slot.starting = tracked;
        return tracked;
    }
    async ensureSlotReady(slot, preferredCwd) {
        if (this.disposed)
            throw new LlmError(labeled('TRANSPORT', 'Antigravity provider was disposed'), 'TRANSPORT');
        const activeMode = this.engineMode();
        if (slot.engineMode !== undefined && slot.engineMode !== activeMode) {
            this.stopSlotProcess(slot, 'Antigravity engine mode changed; restarting ACP front.');
        }
        else if (activeMode === 'native'
            && preferredCwd !== undefined
            && slot.process?.alive === true
            && slot.frontCwd !== undefined
            && slot.frontCwd !== preferredCwd
            && !this.slotHasLiveSessions(slot.process)) {
            this.stopSlotProcess(slot, 'Restarting idle native ACP front in session working directory.');
        }
        if (slot.process?.alive === true)
            return slot.process;
        const proc = await this.launchSlotStart(slot, preferredCwd);
        if (slot.engineMode !== this.engineMode()) {
            this.stopSlotProcess(slot, 'Antigravity engine mode changed during startup; restarting ACP front.');
            return this.launchSlotStart(slot, preferredCwd);
        }
        return proc;
    }
    /**
     * Warm one or all accounts and refresh their per-account catalogs.
     * @param accountId - optional single account to refresh.
     * @returns resolves when discovery finished.
     */
    async warmup(accountId) {
        // Nothing to discover while the account list is empty; the provider stays
        // idle until the settings page adds an account.
        if (this.pool.list().length === 0)
            return;
        if (accountId !== undefined) {
            const target = this.slotFor(accountId);
            target.email = await readAccountEmail(target.layout, this.runCmd, this.platform, this.credentialOptionsFor(target)).catch(() => undefined);
            if (target.email !== undefined && target.email.length > 0) {
                const snap = await this.quotaFor(target.layout.id, true);
                await this.refreshPreflightUnlock(target);
                if (snap.status === 'ok' && snap.availableModels !== undefined && snap.availableModels.length > 0) {
                    this.lastError = undefined;
                    return;
                }
            }
            await this.warmupSlotViaAcp(target);
            return;
        }
        // Hydrate local credential metadata first (zero network calls), then inspect each enabled,
        // non-suspended signed-in account ONCE instead of double-fetching on boot.
        await this.refreshAccountEmails(false);
        const signedIn = [...this.slots.values()].filter(c => c.layout.enabled
            && this.health.get(c.layout.id)?.tosSuspended !== true
            && typeof c.email === 'string'
            && c.email.length > 0);
        if (signedIn.length > 0) {
            const snapshots = await Promise.all(signedIn.map(s => this.quotaFor(s.layout.id, true).catch(() => undefined)));
            const primarySlot = this.slots.get(SYSTEM_ACCOUNT_ID) ?? signedIn[0];
            if (primarySlot !== undefined)
                await this.refreshPreflightUnlock(primarySlot);
            if (snapshots.some(s => s !== undefined && s.status === 'ok' && s.availableModels !== undefined && s.availableModels.length > 0)) {
                this.lastError = undefined;
                return;
            }
        }
        const slot = signedIn[0] ?? this.defaultSlot();
        await this.warmupSlotViaAcp(slot);
    }
    async warmupSlotViaAcp(slot, silent = false) {
        try {
            const proc = await this.ensureSlotReady(slot);
            this.pool.touch(slot.layout.id);
            const result = await proc.newSession({
                cwd: slot.preflight?.workspace ?? slot.layout.workspace,
                mcpServers: [],
            }, { onUpdate: () => undefined }, 120_000);
            this.observeSlotCatalog(slot, result.configOptions, result.models?.availableModels, result._meta);
            if (!silent)
                this.lastError = undefined;
            await proc.closeSession(result.sessionId);
        }
        catch (error) {
            if (!silent)
                this.lastError = redactSecrets(error instanceof Error ? error.message : String(error));
            throw error;
        }
    }
    /** Stop every session, every account process, the bridge, and pending sign-ins. */
    dispose() {
        this.disposing ??= this.disposeOnce();
        return this.disposing;
    }
    async disposeOnce() {
        this.disposed = true;
        if (this.sweeper !== undefined)
            clearInterval(this.sweeper);
        if (this.autoWarmupTimer !== undefined) {
            clearInterval(this.autoWarmupTimer);
            this.autoWarmupTimer = undefined;
        }
        const pendingExits = [];
        const awaitBoundedChildExit = (child) => new Promise((resolve) => {
            const timer = setTimeout(resolve, 6_000);
            timer.unref?.();
            void child.exited.finally(() => {
                clearTimeout(timer);
                resolve();
            });
        });
        for (const child of this.startingLogins.values()) {
            child.terminate();
            pendingExits.push(awaitBoundedChildExit(child));
        }
        this.startingLogins.clear();
        for (const session of this.logins.values()) {
            session.child.terminate();
            pendingExits.push(awaitBoundedChildExit(session.child));
        }
        this.logins.clear();
        this.loginGenerations.clear();
        for (const conv of this.conversations.values()) {
            if (conv.resumeTransportKey !== undefined) {
                this.sessions.forget(conv.dshSessionId);
            }
            else if (conv.turn === undefined) {
                this.persistConversation(conv);
            }
            else {
                conv.turn.abandon('The harness provider was unloaded.');
            }
        }
        this.conversations.clear();
        this.tenants.clear();
        this.usedTurnTags.clear();
        for (const [key, draining] of this.closingTenants.entries()) {
            clearTimeout(draining.timer);
            this.bridge.forgetTenant(key);
        }
        this.closingTenants.clear();
        const inFlightStarts = [];
        for (const slot of this.slots.values()) {
            slot.generation += 1;
            if (slot.startingProcess !== undefined) {
                pendingExits.push(slot.startingProcess.stop());
                slot.startingProcess = undefined;
            }
            if (slot.starting !== undefined)
                inFlightStarts.push(slot.starting);
        }
        if (inFlightStarts.length > 0) {
            await Promise.allSettled(inFlightStarts);
        }
        for (const slot of this.slots.values()) {
            if (slot.process !== undefined) {
                pendingExits.push(slot.process.stop());
            }
            slot.process = undefined;
            slot.startingProcess = undefined;
            slot.starting = undefined;
            slot.engineMode = undefined;
            slot.frontCwd = undefined;
            slot.state = 'idle';
        }
        await Promise.allSettled(pendingExits);
        const bgTasks = [...this.quotaRefreshTasks, ...this.quotaWarmupTasks];
        if (bgTasks.length > 0) {
            let bgTimer;
            await Promise.race([
                Promise.allSettled(bgTasks),
                new Promise((resolve) => {
                    bgTimer = setTimeout(resolve, 2_000);
                    bgTimer.unref?.();
                }),
            ]).finally(() => {
                if (bgTimer !== undefined)
                    clearTimeout(bgTimer);
            });
        }
        await this.bridge.close();
    }
    noteUsage(slot, usage) {
        if (usage === undefined)
            return;
        const input = Math.max(0, Math.round(usage.inputTokens ?? 0));
        const output = Math.max(0, Math.round(usage.outputTokens ?? 0));
        slot.usage.inputTokens += input;
        slot.usage.outputTokens += output;
        slot.usage.totalTokens += Math.max(0, Math.round(usage.totalTokens ?? input + output));
    }
    quotaRemainingFor(accountId, model, now) {
        const cachedQuota = this.quota.peekFor(accountId);
        if (cachedQuota?.status !== 'ok' || cachedQuota.groups.length === 0)
            return undefined;
        const focus = resolveModelQuota(cachedQuota, model);
        if (!focus.entitled)
            return undefined;
        return effectiveRemainingFraction(focus.group, now);
    }
    slotCanServeModel(accountId, model, now = Date.now(), minRemaining = QUOTA_EXHAUSTED_FRACTION) {
        if (!this.servesModel(accountId, model))
            return false;
        if (/argon/i.test(model) && this.pool.cooldownMs(accountId, 'argon', now) > 0)
            return false;
        const slot = this.slots.get(accountId);
        if (slot === undefined)
            return true;
        const healthRec = this.health.get(accountId);
        if (healthRec?.tosSuspended === true
            || slot.verificationRequired === true
            || (slot.authError ?? healthRec?.authError) !== undefined) {
            return false;
        }
        if (slotDisablesModel(slot, model)) {
            return false;
        }
        if (slot.availableModels !== undefined && slot.availableModels.length > 0) {
            const anySlotListsModel = [...this.slots.values()].some(s => s.layout.enabled && s.availableModels?.some(m => m.id === model) === true);
            if (anySlotListsModel && !slot.availableModels.some(m => m.id === model)) {
                return false;
            }
        }
        const cachedQuota = this.quota.peekFor(accountId);
        if (cachedQuota?.status === 'ok' && cachedQuota.groups.length > 0) {
            const focus = resolveModelQuota(cachedQuota, model);
            if (!focus.entitled && focus.reason === 'model-not-entitled')
                return false;
            if (focus.group !== undefined && blockingExhaustedBucket(focus.group, now, minRemaining) !== undefined) {
                return false;
            }
        }
        return true;
    }
    /**
     * Two-pass quota-aware account selector:
     * 1. Prefer accounts above the proactive low-quota threshold (`quotaSwitchThreshold%`),
     *    rotating away from a sticky account once its active weekly or 5-hour window drops low
     *    while another healthier account can serve.
     * 2. Fall back to any non-exhausted account (`> 0.5%`) so remaining capacity is never
     *    wasted when every account is below the reserve threshold.
     */
    chooseAccountForModel(family, model, stickyId, now, options) {
        const reserveFraction = Math.max(QUOTA_EXHAUSTED_FRACTION, this.quotaSwitchThreshold() / 100);
        const quotaOf = (id) => this.quotaRemainingFor(id, model, now);
        const baseAccept = (layout) => options?.excluded?.has(layout.id) !== true
            && (options?.extraAccept === undefined || options.extraAccept(layout));
        if (reserveFraction > QUOTA_EXHAUSTED_FRACTION) {
            const preferred = this.pool.choose(family, stickyId, now, candidate => baseAccept(candidate) && this.slotCanServeModel(candidate.id, model, now, reserveFraction), options?.activeLoad, quotaOf);
            if (preferred !== undefined)
                return preferred;
        }
        return this.pool.choose(family, stickyId, now, candidate => baseAccept(candidate) && this.slotCanServeModel(candidate.id, model, now, QUOTA_EXHAUSTED_FRACTION), options?.activeLoad, quotaOf);
    }
    /**
     * Stream one model step, failing over to another enabled account when the
     * chosen account hits a quota window or lacks model entitlement before any output is emitted.
     * @param options - the model request.
     * @yields stream chunks.
     */
    async *stream(options) {
        if (options.signal?.aborted === true) {
            yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'Request aborted', code: 'ABORTED' } } };
            return;
        }
        // An empty account list is a configuration the user can repair in one step
        // from the settings page, so it reports as a sign-in failure instead of
        // surfacing as a quota exhaustion with no account rows.
        if (!this.pool.list().some(layout => layout.enabled)) {
            throw new LlmError(labeled('AUTH', NO_ACCOUNT_MESSAGE), 'AUTH');
        }
        const declaredPurpose = options.purpose;
        const purpose = declaredPurpose !== undefined && declaredPurpose.length > 0 ? declaredPurpose : MAIN_PURPOSE;
        const scope = options.sessionId ?? `anon-${randomBytes(6).toString('hex')}`;
        const key = `${scope}|${purpose}`;
        const release = await this.mutex.acquire(key);
        const family = familyForModel(options.model);
        const cooldownKey = /argon/i.test(options.model) ? 'argon' : family;
        const attempted = new Set();
        let conv;
        let emitted = false;
        try {
            conv = await this.acquireConversation(key, purpose, options.sessionId);
            conv.lastUsed = Date.now();
            for (;;) {
                const now = Date.now();
                const liveByAccount = new Map();
                for (const c of this.conversations.values()) {
                    if (c.sessionId !== undefined && c.accountId !== undefined) {
                        liveByAccount.set(c.accountId, (liveByAccount.get(c.accountId) ?? 0) + 1);
                    }
                }
                const pinnedId = options.sessionId !== undefined
                    ? this.sessionAccountPins.get(options.sessionId)?.accountId
                    : undefined;
                // An explicit per-session pin stays on its account until that account
                // is actually exhausted/unhealthy; normal sticky turns rotate proactively
                // at `quotaSwitchThreshold%` while another healthier account can serve.
                let layout;
                if (pinnedId !== undefined && !attempted.has(pinnedId)) {
                    const pinnedLayout = this.pool.get(pinnedId);
                    if (pinnedLayout !== undefined
                        && pinnedLayout.enabled
                        && this.pool.cooldownMs(pinnedId, family, now) === 0
                        && this.slotCanServeModel(pinnedId, options.model, now, QUOTA_EXHAUSTED_FRACTION)) {
                        layout = pinnedLayout;
                    }
                }
                if (layout === undefined) {
                    const sticky = conv.accountId ?? this.activeAccountId;
                    layout = this.chooseAccountForModel(family, options.model, sticky, now, {
                        excluded: attempted,
                        activeLoad: id => liveByAccount.get(id) ?? 0,
                    });
                }
                if (layout === undefined)
                    throw this.poolExhausted(family, attempted, options.model, cooldownKey);
                const slot = this.slotFor(layout.id);
                let releasedStalePin = false;
                const releaseStalePinIfSwitched = () => {
                    if (releasedStalePin
                        || purpose !== MAIN_PURPOSE
                        || options.sessionId === undefined
                        || pinnedId === undefined
                        || layout.id === pinnedId) {
                        return;
                    }
                    releasedStalePin = true;
                    if (this.sessionAccountPins.get(options.sessionId)?.accountId === pinnedId) {
                        this.sessionAccountPins.delete(options.sessionId);
                        writeSessionAccountPins(this.sessionAccountsFile, this.sessionAccountPins);
                        this.host.log.info(`antigravity-acp: session "${options.sessionId}" failed over from pinned "${pinnedId}" to "${layout.id}"; released stale session pin`);
                    }
                };
                try {
                    for await (const chunk of this.attempt(conv, slot, options)) {
                        emitted = true;
                        releaseStalePinIfSwitched();
                        yield chunk;
                    }
                    releaseStalePinIfSwitched();
                    return;
                }
                catch (error) {
                    if (emitted) {
                        const replacement = await this.recordPostEmitFailure(conv, slot, options.model, family, cooldownKey, attempted, error);
                        throw replacement ?? error;
                    }
                    if (attempted.has(layout.id))
                        throw error;
                    if (isUnknownModelFailure(error)) {
                        slot.disabledModels = [...new Set([...(slot.disabledModels ?? []), options.model])];
                        await this.failover(conv, slot, options.model, attempted, {
                            reject: () => error,
                            log: `antigravity-acp: account "${layout.id}" is not entitled to ${options.model}; failing over to another account`,
                            reason: 'The account serving this conversation does not offer the requested model.',
                        });
                        continue;
                    }
                    // Degraded-route failures ask the harness retry layer for the identical
                    // request instead of upstream quota: they must never cool an account
                    // down, park one, or fail the step over to another account.
                    if (isReanswerFailure(error))
                        throw error;
                    const code = failureCode(error);
                    if (code === 'RATE_LIMIT') {
                        // Upstream overload, not an exhausted window: cool the account for
                        // the stated delay and fail over when someone else can serve the
                        // model; with no other account, rethrow so the harness retry layer
                        // asks upstream again instead of burning a whole family window.
                        const message = error instanceof Error ? error.message : String(error);
                        const retryAfterMs = retryAfterMsFromError(error);
                        await this.failover(conv, slot, options.model, attempted, {
                            reject: () => new LlmError(message, 'RATE_LIMIT', {
                                cause: error,
                                ...retryAfterMs === undefined ? {} : { providerRetryAfterMs: retryAfterMs },
                            }),
                            cool: () => {
                                const sharedArgon = slot.subscriptionTier === 'ULTRA' || slot.argonSharedWithGemini === true;
                                const transientKey = cooldownKey === 'argon' && !sharedArgon ? 'argon' : family;
                                this.pool.exhaust(layout.id, transientKey, Date.now() + (retryAfterMs ?? TRANSIENT_COOLDOWN_MS), message);
                            },
                            log: `antigravity-acp: account "${layout.id}" is briefly rate limited on ${options.model} (${message}); cooling down and moving to the next account`,
                            reason: 'The account serving this conversation is briefly rate limited.',
                        });
                        continue;
                    }
                    if (code === 'AUTH') {
                        this.observeRuntimeFailure(slot, error);
                        const message = error instanceof Error ? error.message : String(error);
                        await this.failover(conv, slot, options.model, attempted, {
                            reject: () => error,
                            log: `antigravity-acp: account "${layout.id}" failed authentication (${message}); moving to the next account`,
                            reason: 'The account serving this conversation requires sign-in or verification.',
                        });
                        continue;
                    }
                    if (!isQuotaFailure(error))
                        throw error;
                    const message = error instanceof Error ? error.message : String(error);
                    await this.failover(conv, slot, options.model, attempted, {
                        cool: () => {
                            const sharedArgon = slot.subscriptionTier === 'ULTRA' || slot.argonSharedWithGemini === true;
                            const parkKey = cooldownKey === 'argon' && !sharedArgon ? 'argon' : family;
                            this.pool.exhaustFor(layout.id, parkKey, resetTimeFromError(error), message);
                            this.scheduleQuotaRefresh(layout.id, true);
                        },
                        log: `antigravity-acp: account "${layout.id}" cannot serve ${options.model} (${message}); moving to the next account`,
                        reason: 'The account serving this conversation ran out of quota.',
                    });
                }
            }
        }
        finally {
            try {
                if (conv !== undefined) {
                    conv.opening = false;
                    await this.afterStep(conv);
                }
            }
            finally {
                release();
            }
        }
    }
    /**
     * Record an account failure that happened after chunks were already emitted
     * (for example XHigh streamed reasoning before hitting a 5-hour quota limit
     * or auth rejection): park/detach the failing account so the next retry or
     * turn automatically rotates to a healthy account.
     */
    async recordPostEmitFailure(conv, slot, model, family, cooldownKey, attempted, error) {
        if (isReanswerFailure(error))
            return undefined;
        const failoverRetry = (message) => {
            if (!this.hasAnotherAccount(slot.layout.id, attempted, model))
                return undefined;
            return new LlmError(labeled('RATE_LIMIT', `${message} (switching to another Antigravity account)`), 'RATE_LIMIT', {
                cause: error,
                providerRetryAfterMs: 100,
            });
        };
        if (isUnknownModelFailure(error)) {
            slot.disabledModels = [...new Set([...(slot.disabledModels ?? []), model])];
            this.dropTurn(conv, 'The account serving this conversation does not offer the requested model.');
            await this.resetSession(conv);
            conv.accountId = undefined;
            return failoverRetry(error instanceof Error ? error.message : String(error));
        }
        const code = failureCode(error);
        if (code === 'AUTH') {
            this.observeRuntimeFailure(slot, error);
            const message = error instanceof Error ? error.message : String(error);
            this.dropTurn(conv, 'The account serving this conversation requires sign-in or verification.');
            await this.resetSession(conv);
            conv.accountId = undefined;
            return failoverRetry(message);
        }
        if (code === 'RATE_LIMIT') {
            if (!this.hasAnotherAccount(slot.layout.id, attempted, model))
                return undefined;
            const message = error instanceof Error ? error.message : String(error);
            const retryAfterMs = retryAfterMsFromError(error);
            const sharedArgon = slot.subscriptionTier === 'ULTRA' || slot.argonSharedWithGemini === true;
            const transientKey = cooldownKey === 'argon' && !sharedArgon ? 'argon' : family;
            this.pool.exhaust(slot.layout.id, transientKey, Date.now() + (retryAfterMs ?? TRANSIENT_COOLDOWN_MS), message);
            this.host.log.warn(`antigravity-acp: account "${slot.layout.id}" hit post-emit rate limit on ${model} (${message}); cooled down for next step`);
            this.dropTurn(conv, 'The account serving this conversation is briefly rate limited.');
            await this.resetSession(conv);
            conv.accountId = undefined;
            return failoverRetry(message);
        }
        if (!isQuotaFailure(error))
            return undefined;
        const message = error instanceof Error ? error.message : String(error);
        const sharedArgon = slot.subscriptionTier === 'ULTRA' || slot.argonSharedWithGemini === true;
        const parkKey = cooldownKey === 'argon' && !sharedArgon ? 'argon' : family;
        this.pool.exhaustFor(slot.layout.id, parkKey, resetTimeFromError(error), message);
        this.scheduleQuotaRefresh(slot.layout.id, true);
        this.host.log.warn(`antigravity-acp: account "${slot.layout.id}" hit post-emit quota limit on ${model} (${message}); parked for next step`);
        this.dropTurn(conv, 'The account serving this conversation ran out of quota.');
        await this.resetSession(conv);
        conv.accountId = undefined;
        return failoverRetry(message);
    }
    /**
     * Move one failed step to the next account: record the failure on the account
     * that served it, then reset the conversation so the retry opens a fresh ACP
     * session elsewhere.
     * @param conv - the conversation being served.
     * @param slot - the account whose attempt failed.
     * @param model - requested model id.
     * @param attempted - accounts already tried in this step.
     * @param outcome.reject - builds the error rethrown when no other account can serve the step; omitted when the account is parked unconditionally.
     * @param outcome.cool - records this account's own cooldown; omitted when the failure already marked the account (a model denial).
     * @param outcome.log - warning line for the server log.
     * @param outcome.reason - why the abandoned turn was dropped.
     */
    async failover(conv, slot, model, attempted, outcome) {
        if (outcome.reject !== undefined && !this.hasAnotherAccount(slot.layout.id, attempted, model))
            throw outcome.reject();
        attempted.add(slot.layout.id);
        outcome.cool?.();
        this.host.log.warn(outcome.log);
        this.dropTurn(conv, outcome.reason);
        await this.resetSession(conv);
        conv.accountId = undefined;
    }
    /**
     * Whether an account other than the failed one could still serve this step.
     * @param accountId - account whose attempt failed.
     * @param attempted - accounts already tried in this step.
     * @param model - requested model id.
     * @returns true when one enabled, untried, non-cooled-down account can serve the model now.
     */
    hasAnotherAccount(accountId, attempted, model) {
        const now = Date.now();
        const family = familyForModel(model);
        return this.pool.list().some(c => c.enabled
            && c.id !== accountId
            && !attempted.has(c.id)
            && this.pool.cooldownMs(c.id, family, now) === 0
            && this.slotCanServeModel(c.id, model, now));
    }
    /** One attempt of a step on one account; throws when that account cannot serve it. */
    async *attempt(conv, slot, options) {
        if (conv.accountId !== slot.layout.id) {
            this.dropTurn(conv, 'Rebuilding on another account.');
            await this.resetSession(conv);
            conv.accountId = slot.layout.id;
        }
        const desiredMode = this.engineMode();
        let promptCloak = this.effectivePromptCloak(desiredMode);
        let systemText;
        let preparedMessages;
        let nativeReq;
        let preferredNativeCwd;
        if (desiredMode === 'native') {
            nativeReq = prepareNativeRequest(options);
            systemText = nativeReq.rulesText;
            preparedMessages = nativeReq.messages;
            preferredNativeCwd = canonicalizeExistingDir(nativeReq.sessionContext.cwd);
        }
        else {
            const split = splitSystem(options, promptCloak);
            systemText = split.system;
            preparedMessages = split.messages;
        }
        const preCheckCwd = desiredMode === 'native'
            ? (preferredNativeCwd ?? canonicalizeExistingDir(slot.layout.workspace) ?? slot.layout.workspace)
            : slot.layout.workspace;
        if (conv.sessionId !== undefined
            && ((conv.engineMode !== undefined && conv.engineMode !== desiredMode)
                || (conv.promptCloak !== undefined && conv.promptCloak !== promptCloak)
                || (conv.sessionCwd !== undefined && conv.sessionCwd !== preCheckCwd))) {
            this.dropTurn(conv, 'Session engine mode, prompt cloaking, or working directory changed; rebuilding ACP session.');
            await this.resetSession(conv);
        }
        const proc = await this.ensureSlotReady(slot, desiredMode === 'native' ? preferredNativeCwd : undefined);
        const engineMode = slot.engineMode ?? desiredMode;
        const activeCloak = this.effectivePromptCloak(engineMode);
        if (engineMode !== desiredMode || activeCloak !== promptCloak) {
            promptCloak = activeCloak;
            // Mode or cloaking flipped while ensureSlotReady awaited; align prepared request to the running state.
            if (engineMode === 'native') {
                nativeReq = prepareNativeRequest(options);
                systemText = nativeReq.rulesText;
                preparedMessages = nativeReq.messages;
                preferredNativeCwd = canonicalizeExistingDir(nativeReq.sessionContext.cwd);
            }
            else {
                nativeReq = undefined;
                const split = splitSystem(options, promptCloak);
                systemText = split.system;
                preparedMessages = split.messages;
            }
        }
        const effectiveCwd = engineMode === 'native'
            ? (preferredNativeCwd ?? canonicalizeExistingDir(slot.layout.workspace) ?? slot.layout.workspace)
            : slot.layout.workspace;
        const sandboxMode = engineMode === 'native'
            ? (nativeReq?.sessionContext.sandboxMode ?? 'workspace-write')
            : undefined;
        const writableRoots = engineMode === 'native'
            ? buildWritableRoots(effectiveCwd, nativeReq?.sessionContext ?? {})
            : [];
        if (conv.sessionId !== undefined
            && ((conv.engineMode !== undefined && conv.engineMode !== engineMode)
                || (conv.promptCloak !== undefined && conv.promptCloak !== promptCloak)
                || (conv.sessionCwd !== undefined && conv.sessionCwd !== effectiveCwd))) {
            this.dropTurn(conv, 'Session engine mode, prompt cloaking, or working directory changed; rebuilding ACP session.');
            await this.resetSession(conv);
        }
        const filteredTools = filterToolsForEngineMode(options.tools, engineMode);
        const activeSchemas = resolveActiveToolSchemas(filteredTools, preparedMessages);
        const tools = toBridgeTools(activeSchemas, promptCloak);
        conv.toolNames = new Set(tools.map(t => t.name));
        conv.sandboxMode = sandboxMode;
        conv.writableRoots = writableRoots;
        const effort = this.effectiveEffort(options.model, asEffort(options.reasoningEffort) ?? this.defaultEffort());
        const key = reanswerKey(options, `${String(promptCloak)}|${systemText}`);
        const turnKey = userTurnKey(options, preparedMessages);
        if (this.turnBudgets.get(conv)?.turnKey !== turnKey)
            this.turnBudgets.set(conv, { turnKey, granted: 0 });
        if (conv.reanswer.key !== key) {
            // A different request: a pending re-answer is stale, this one starts fresh.
            conv.reanswer.key = key;
            conv.reanswer.granted = 0;
            conv.reanswer.blocks = [];
            conv.reanswer.blocksAreReplay = false;
            conv.reanswer.awaiting = false;
            conv.reanswer.freshSession = false;
            conv.transportRetryCount = 0;
        }
        if (conv.reanswer.awaiting) {
            yield* this.reanswer(conv, slot, proc, options, effort, systemText, preparedMessages, activeSchemas, tools, engineMode, promptCloak, effectiveCwd, sandboxMode, writableRoots);
            return;
        }
        if (conv.resumeTransportKey !== undefined) {
            const canResume = conv.resumeTransportKey === key
                && conv.sessionId !== undefined
                && conv.process === proc
                && conv.model === options.model
                && conv.effort === effort
                && !conv.dirty
                && historyPrefixIntact(conv, systemText, preparedMessages);
            conv.resumeTransportKey = undefined;
            if (canResume) {
                const leadingSysNotice = this.consumeLeadingSystemDelta(conv, systemText, promptCloak);
                const deferred = conv.pendingNextPromptText.splice(0);
                const toolDelta = consumeToolDelta(conv, tools);
                const resumeNotice = '[HARNESS_NOTICE] The previous generation was interrupted by a transient upstream/network issue. Continue directly from the latest user request and completed tool results already in this session without repeating completed actions. If you were generating a large file write/edit or very long response that may have dropped mid-stream, split it into smaller incremental writes/edits (one section at a time) so each step finishes quickly.';
                const resumeText = [...deferred, leadingSysNotice, toolDelta, resumeNotice].filter(Boolean).join('\n\n');
                const blocks = [{ type: 'text', text: resumeText }];
                const nextKnownIds = messageIds(preparedMessages);
                conv.reportedToolCalls.clear();
                const retryTurn = new AcpTurn(this.nextTurnTag(preparedMessages), engineMode === 'native');
                conv.transportRetryCount += 1;
                conv.turn = retryTurn;
                conv.health.beginTurn();
                conv.reanswer.key = key;
                conv.reanswer.blocks = blocks;
                conv.reanswer.blocksAreReplay = false;
                conv.reanswer.awaiting = false;
                conv.reanswer.freshSession = false;
                if (conv.sessionId !== undefined)
                    this.pinUsageCursors(conv, sessionDbPath(slot.layout.geminiDir, conv.sessionId));
                this.lastAccount = slot.layout.id;
                this.pool.touch(slot.layout.id);
                this.startPrompt(conv, proc, blocks);
                yield* this.pump(conv, slot, proc, options, effort, { nextKnownIds });
                return;
            }
            conv.dirty = true;
        }
        if (conv.turn !== undefined
            && conv.turn.pendingCalls.size > 0
            && conv.sessionId !== undefined
            && conv.process === proc
            && !conv.dirty
            && !conv.turn.finished) {
            if (!historyPrefixIntact(conv, systemText, preparedMessages)) {
                this.dropTurn(conv, 'The conversation history was compacted or rewritten; rebuilding the session from the harness history.');
            }
            else {
                const resumed = await this.deliverResults(conv, slot, preparedMessages, proc, tools, promptCloak, systemText);
                if (resumed) {
                    yield* this.pump(conv, slot, proc, options, effort, { nextKnownIds: messageIds(preparedMessages) });
                    return;
                }
                this.dropTurn(conv, 'The conversation history changed; the harness restarted this turn.');
            }
        }
        else if (conv.turn !== undefined) {
            this.dropTurn(conv, 'Superseded by a newer request.');
        }
        let resumedFromDisk = false;
        if (conv.sessionId === undefined && !conv.dirty && conv.purpose === MAIN_PURPOSE && conv.dshSessionId !== undefined) {
            resumedFromDisk = await this.tryResumePersistedSession(conv, slot, engineMode, promptCloak, effectiveCwd, systemText, preparedMessages, activeSchemas, proc);
        }
        const plan = planPrompt(conv, systemText, preparedMessages, this.host.config.provider);
        if (plan.rebuild)
            await this.resetSession(conv);
        conv.sandboxMode = sandboxMode;
        conv.writableRoots = writableRoots;
        const freshSession = conv.sessionId === undefined;
        if (freshSession) {
            const openSystemText = engineMode === 'bridge' && plan.rebuild && plan.history.length > 0
                ? resolveReplaySystemPrompt(options, plan.history, promptCloak)
                : systemText;
            conv.systemHash = digest(systemText);
            conv.leadingSystemText = systemText;
            conv.lastSystemText = openSystemText;
            await this.openSession(conv, slot, engineMode, promptCloak, effectiveCwd, openSystemText, activeSchemas, tools, proc);
        }
        const switched = await this.select(conv, proc, options.model, effort);
        const settleMs = this.host.config.coldSwitchSettleMs ?? 80;
        if ((freshSession || resumedFromDisk) && switched && settleMs > 0) {
            await new Promise(resolve => setTimeout(resolve, settleMs));
        }
        const unlockStatus = slot.preflight?.unlock.status ?? 'unknown';
        const replayBudget = unlockStatus === 'unlocked'
            ? UNLOCKED_REPLAY_BUDGET_BYTES
            : LOCKED_REPLAY_BUDGET_BYTES;
        let blocks;
        if (plan.rebuild) {
            for (const m of plan.input) {
                if (m.role === 'system' && classifySystemMessage(m) !== 'delta') {
                    const baseline = systemBaselineText(m);
                    conv.lastSystemText = promptCloak ? sanitizeSystemPrompt(baseline) : baseline;
                }
            }
            const replayed = await replayPromptWithStats(plan.history, plan.input, this.host.readImage, replayBudget, promptCloak);
            blocks = replayed.blocks;
            if (replayed.droppedMessages > 0) {
                conv.health.noteReplayTruncation(replayed.droppedMessages, replayed.budgetBytes, unlockStatus);
                this.host.log.warn(`antigravity-acp: [${slot.layout.id}] replay omitted ${replayed.droppedMessages} earlier message(s) to fit ${replayed.budgetBytes}B budget (unlock=${unlockStatus})`);
            }
        }
        else {
            const leadingSysNotice = this.consumeLeadingSystemDelta(conv, systemText, promptCloak);
            const compactInput = this.diffSystemMessages(conv, plan.input, promptCloak);
            blocks = await inputPrompt(compactInput, this.host.readImage, { omitPureToolUpdates: true, cloak: promptCloak });
            const deferred = conv.pendingNextPromptText.splice(0);
            const toolDelta = consumeToolDelta(conv, tools);
            const prefix = [...deferred, leadingSysNotice, toolDelta].filter(Boolean).join('\n\n');
            if (prefix.length > 0)
                blocks.unshift({ type: 'text', text: `${prefix}\n\n` });
        }
        const nextKnownIds = messageIds(preparedMessages);
        conv.reportedToolCalls.clear();
        conv.turn = new AcpTurn(this.nextTurnTag(preparedMessages), engineMode === 'native');
        conv.health.beginTurn();
        // Record the request this prompt belongs to; a rebuild above (which
        // replaced the whole bookkeeping object) already cleared it.
        conv.reanswer.key = key;
        conv.reanswer.blocks = blocks;
        conv.reanswer.blocksAreReplay = plan.rebuild;
        conv.reanswer.awaiting = false;
        conv.reanswer.freshSession = false;
        if (conv.sessionId !== undefined)
            this.pinUsageCursors(conv, sessionDbPath(slot.layout.geminiDir, conv.sessionId));
        this.lastAccount = slot.layout.id;
        this.pool.touch(slot.layout.id);
        this.startPrompt(conv, proc, blocks);
        yield* this.pump(conv, slot, proc, options, effort, { nextKnownIds });
    }
    /**
     * Re-send one request that DSH retried after a degraded attempt: continue the
     * warm ACP session with the reroll notice, or — when the degraded attempt never
     * completed a round in a cold session, or the same session's reroll already
     * failed once and the fallback pool's block cache keeps matching its prefix —
     * replace the session and re-send the original prompt (cold) or a full history
     * replay (warm).
     * @param conv - the conversation whose bookkeeping holds the pending record.
     * @param slot - account serving this conversation.
     * @param proc - its ACP front.
     * @param options - the repeated request.
     * @param effort - resolved reasoning effort.
     * @param system - request system text.
     * @param messages - prepared conversation messages.
     * @param activeSchemas - tools active for this step.
     * @param tools - their bridge descriptors.
     * @param engineMode - active engine mode.
     * @param effectiveCwd - working directory for the ACP session.
     * @param sandboxMode - extracted file sandbox mode in `native` mode.
     * @param writableRoots - writable roots under `workspace-write` in `native` mode.
     * @yields stream chunks of the re-answer.
     */
    async *reanswer(conv, slot, proc, options, effort, system, messages, activeSchemas, tools, engineMode, promptCloak, effectiveCwd, sandboxMode, writableRoots) {
        const state = conv.reanswer;
        const reanswerMessages = messages;
        const fresh = state.freshSession || conv.sessionId === undefined;
        const original = state.blocks;
        state.awaiting = false;
        state.freshSession = false;
        conv.reportedToolCalls.clear();
        conv.health.beginTurn();
        let blocks;
        if (fresh) {
            // A cold session that never finished a round is replaced with its own prompt
            // replayed verbatim; a session whose recorded blocks were incremental or empty
            // (e.g. a tool-result step) gets a full history replay instead, so escaping
            // the poisoned session never loses the conversation that session was carrying.
            const replayEscaped = state.blocksAreReplay !== true || original.length === 0;
            await this.resetSession(conv, false, true);
            const plan = replayEscaped
                ? planPrompt(conv, system, reanswerMessages, this.host.config.provider)
                : undefined;
            conv.reanswer.key = state.key;
            conv.reanswer.granted = state.granted;
            conv.reanswer.blocks = original;
            conv.reanswer.blocksAreReplay = state.blocksAreReplay;
            let replayHistory = [];
            if (plan !== undefined) {
                replayHistory = plan.history;
            }
            else if (original.length > 0) {
                let cut = reanswerMessages.length;
                while (cut > 0) {
                    const role = reanswerMessages[cut - 1]?.role;
                    if (role !== 'user' && role !== 'developer' && role !== 'system')
                        break;
                    cut--;
                }
                replayHistory = reanswerMessages.slice(0, cut);
            }
            const openSystem = engineMode === 'bridge' && replayHistory.length > 0
                ? resolveReplaySystemPrompt(options, replayHistory, promptCloak)
                : system;
            conv.systemHash = digest(system);
            conv.leadingSystemText = system;
            conv.lastSystemText = openSystem;
            // Tag the replayed system text so the fresh session's first 2048-token block hashes
            // differently upstream: the fallback pool's prefix cache no longer matches this request.
            await this.openSession(conv, slot, engineMode, promptCloak, effectiveCwd, `[reanswer:${conv.tag}:${state.granted}]\n\n${openSystem}`, activeSchemas, tools, proc);
            const freshDb = sessionDbPath(slot.layout.geminiDir, conv.sessionId);
            this.pinUsageCursors(conv, freshDb);
            await this.select(conv, proc, options.model, effort);
            if (plan !== undefined) {
                for (const m of plan.input) {
                    if (m.role === 'system' && classifySystemMessage(m) !== 'delta') {
                        const baseline = systemBaselineText(m);
                        conv.lastSystemText = promptCloak ? sanitizeSystemPrompt(baseline) : baseline;
                    }
                }
                const unlockStatus = slot.preflight?.unlock.status ?? 'unknown';
                const replayBudget = unlockStatus === 'unlocked'
                    ? UNLOCKED_REPLAY_BUDGET_BYTES
                    : LOCKED_REPLAY_BUDGET_BYTES;
                const replayed = await replayPromptWithStats(plan.history, plan.input, this.host.readImage, replayBudget, promptCloak);
                blocks = replayed.blocks;
                if (replayed.droppedMessages > 0) {
                    conv.health.noteReplayTruncation(replayed.droppedMessages, replayed.budgetBytes, unlockStatus);
                    this.host.log.warn(`antigravity-acp: [${slot.layout.id}] reanswer replay omitted ${replayed.droppedMessages} earlier message(s) to fit ${replayed.budgetBytes}B budget (unlock=${unlockStatus})`);
                }
                // A later replacement of this session must re-send the full replay, not the
                // stale incremental input the replaced session was originally sent.
                conv.reanswer.blocks = blocks;
                conv.reanswer.blocksAreReplay = true;
            }
            else {
                if (original.length > 0) {
                    for (const m of reanswerMessages.slice(replayHistory.length)) {
                        if (m.role === 'system' && classifySystemMessage(m) !== 'delta') {
                            const baseline = systemBaselineText(m);
                            conv.lastSystemText = promptCloak ? sanitizeSystemPrompt(baseline) : baseline;
                        }
                    }
                }
                blocks = original.length > 0 ? original : [{ type: 'text', text: REROLL_CONTINUATION_PROMPT }];
            }
        }
        else {
            conv.promptGen++;
            await Promise.race([conv.promptSettled, delay(3_000)]);
            const deferred = conv.pendingNextPromptText.splice(0);
            const prefix = deferred.length > 0 ? `${deferred.join('\n\n')}\n\n` : '';
            blocks = [{ type: 'text', text: `${prefix}${REROLL_CONTINUATION_PROMPT}` }];
        }
        conv.sandboxMode = sandboxMode;
        conv.writableRoots = writableRoots;
        conv.turn = new AcpTurn(this.nextTurnTag(reanswerMessages), engineMode === 'native');
        this.lastAccount = slot.layout.id;
        this.pool.touch(slot.layout.id);
        this.startPrompt(conv, proc, blocks);
        yield* this.pump(conv, slot, proc, options, effort, { nextKnownIds: messageIds(reanswerMessages) });
    }
    async tryResumePersistedSession(conv, slot, engineMode, promptCloak, effectiveCwd, system, messages, activeSchemas, proc) {
        const dshId = conv.dshSessionId;
        if (dshId === undefined)
            return false;
        const persisted = this.sessions.get(dshId);
        if (persisted === undefined || persisted.accountId !== slot.layout.id)
            return false;
        if ((persisted.engineMode ?? 'bridge') !== engineMode) {
            this.sessions.forget(dshId);
            return false;
        }
        if ((persisted.promptCloak ?? ((persisted.engineMode ?? 'bridge') === 'bridge')) !== promptCloak) {
            this.sessions.forget(dshId);
            return false;
        }
        if ((persisted.sessionCwd ?? slot.layout.workspace) !== effectiveCwd) {
            this.sessions.forget(dshId);
            return false;
        }
        const persistedLeading = persisted.leadingSystemText ?? persisted.lastSystemText;
        const systemIntact = persisted.systemHash === digest(system)
            || canIncrementallyUpdateSystem(persistedLeading, system);
        if (!systemIntact) {
            this.sessions.forget(dshId);
            return false;
        }
        if (persisted.knownIds.length > messages.length
            || !persisted.knownIds.every((id, idx) => messages[idx]?.id === id)) {
            this.sessions.forget(dshId);
            return false;
        }
        const issued = new Set(persisted.issuedIds);
        const rest = pendingInput(messages.slice(persisted.knownIds.length), message => isOwnMessage(message, this.host.config.provider, issued));
        if (rest.length === 0) {
            this.sessions.forget(dshId);
            return false;
        }
        const caps = proc.initializeResult?.agentCapabilities;
        const dbExists = existsSync(sessionDbPath(slot.layout.geminiDir, persisted.acpSessionId));
        if (!dbExists && caps?.loadSession !== true && caps?.sessionCapabilities?.load === undefined) {
            return false;
        }
        syncOAuthToken(slot.layout.geminiDir, slot.layout.homeDir, slot.env);
        this.pool.touch(slot.layout.id);
        try {
            const maxAttempts = SESSION_BOOT_RETRY_DELAYS_MS.length + 1;
            let result;
            let loadedSessionId = persisted.acpSessionId;
            for (let attempt = 0; attempt < maxAttempts; attempt++) {
                conv.reportedToolCalls.clear();
                conv.advertisedTools = persisted.advertisedTools.map(t => ({ ...t }));
                conv.advertisedToolNames = new Set(persisted.advertisedTools.map(t => t.name));
                conv.knownTools = new Map(persisted.knownTools);
                conv.engineMode = engineMode;
                conv.promptCloak = promptCloak;
                conv.sessionCwd = effectiveCwd;
                const mount = this.mountConversationBridge(conv, slot, engineMode, promptCloak, system, activeSchemas);
                const loaded = await proc.loadSession({
                    sessionId: persisted.acpSessionId,
                    cwd: effectiveCwd,
                    mcpServers: mount.mcpServers,
                    _meta: { antigravity: { systemPrompt: { append: mount.systemAppend } } },
                }, mount.listener, 60_000);
                loadedSessionId = loaded.sessionId || persisted.acpSessionId;
                const modelOption = loaded.configOptions?.find(o => o.category === 'model' || o.id === 'model');
                if (modelOption?.options !== undefined && modelOption.options.length === 0 && (loaded.models?.availableModels?.length ?? 0) === 0) {
                    this.host.log.warn(`antigravity-acp: [${slot.layout.id}] session/load worker for ${loadedSessionId} returned an empty model catalog (attempt ${attempt + 1}/${maxAttempts}); closing worker to retry`);
                    await proc.closeSession(loadedSessionId).catch(() => undefined);
                    detachBridge(conv, tenant => this.releaseTenant(tenant));
                    const backoffMs = SESSION_BOOT_RETRY_DELAYS_MS[attempt];
                    if (backoffMs !== undefined) {
                        await delay(backoffMs);
                        continue;
                    }
                    throw new SessionBootDegradedError('Antigravity loaded the ACP session with an empty model catalog (likely a transient upstream timeout); retry shortly.');
                }
                const bootHealth = inspectSessionBootHealth(slot.layout.logFile, loadedSessionId, engineMode);
                if (!bootHealth.ok) {
                    this.host.log.warn(`antigravity-acp: [${slot.layout.id}] session/load worker for ${loadedSessionId} booted degraded (${bootHealth.reason}: ${bootHealth.detail}; attempt ${attempt + 1}/${maxAttempts})`);
                    await proc.closeSession(loadedSessionId).catch(() => undefined);
                    detachBridge(conv, tenant => this.releaseTenant(tenant));
                    const backoffMs = SESSION_BOOT_RETRY_DELAYS_MS[attempt];
                    if (backoffMs !== undefined) {
                        await delay(backoffMs);
                        continue;
                    }
                    throw new SessionBootDegradedError(`Antigravity session/load failed to initialize customization flags or model catalog (${bootHealth.reason}: ${bootHealth.detail}); retry shortly.`);
                }
                result = loaded;
                break;
            }
            if (result === undefined)
                throw new SessionBootDegradedError('Antigravity session/load did not yield a healthy worker.');
            conv.sessionId = loadedSessionId;
            conv.process = proc;
            conv.engineMode = engineMode;
            conv.promptCloak = promptCloak;
            conv.sessionCwd = effectiveCwd;
            conv.configOptions = result.configOptions ?? [];
            conv.systemHash = persisted.systemHash;
            conv.leadingSystemText = persistedLeading;
            conv.lastSystemText = persisted.lastSystemText ?? persistedLeading ?? system;
            conv.pendingNextPromptText = persisted.pendingNextPromptText !== undefined ? [...persisted.pendingNextPromptText] : [];
            conv.knownIds = [...persisted.knownIds];
            conv.issuedIds = new Set(persisted.issuedIds);
            conv.model = undefined;
            conv.effort = undefined;
            conv.dirty = false;
            this.observeSlotCatalog(slot, result.configOptions, result.models?.availableModels, result._meta);
            return true;
        }
        catch (error) {
            conv.engineMode = undefined;
            conv.promptCloak = undefined;
            conv.sessionCwd = undefined;
            detachBridge(conv, tenant => this.releaseTenant(tenant));
            if (error instanceof SessionBootDegradedError) {
                // Keep the persisted session binding intact: the durable session itself is valid and
                // only transient upstream bootstrap calls failed during worker startup.
                throw new LlmError(labeled('TRANSPORT', error.message), 'TRANSPORT', { cause: error });
            }
            const mapped = mapError(error);
            const mappedCode = mapped.code;
            const errMsg = mapped instanceof Error ? mapped.message : String(mapped);
            const isPermanentMissingSession = /not found|unknown session|does not exist|no such|corrupt|invalid session|unsupported/i.test(errMsg);
            if (!isPermanentMissingSession
                && (error instanceof JsonRpcClosedError || mappedCode === 'TRANSPORT' || mappedCode === 'TIMEOUT' || mappedCode === 'RATE_LIMIT')) {
                // Transient network/timeout/process hiccup during session/load: keep the persisted
                // session binding intact so DSH's retry resumes the durable ACP session instead of
                // wiping it and falling back to a truncated session/new rebuild.
                this.host.log.warn(`antigravity-acp: transient session/load failure for ${persisted.acpSessionId} (${errMsg}); preserving persisted binding for retry`);
                throw mapped;
            }
            this.sessions.forget(dshId);
            this.host.log.info(`antigravity-acp: session/load unavailable for ${persisted.acpSessionId} (${error instanceof Error ? error.message : String(error)}); falling back to session/new`);
            return false;
        }
    }
    /** Explain why no account could serve a step, one line per account. */
    poolExhausted(family, attempted, model, cooldownKey) {
        const now = Date.now();
        let retryAfterMs;
        const rows = this.pool.list().map((layout) => {
            const failed = attempted.has(layout.id) ? ' (failed this step)' : '';
            if (!layout.enabled)
                return `${layout.id} disabled${failed}`;
            const slot = this.slots.get(layout.id);
            const healthRec = this.health.get(layout.id);
            if (healthRec?.tosSuspended === true)
                return `${layout.id} suspended (ToS)${failed}`;
            if (slot?.verificationRequired === true)
                return `${layout.id} verification required${failed}`;
            if ((slot?.authError ?? healthRec?.authError) !== undefined)
                return `${layout.id} auth expired${failed}`;
            if (!this.servesModel(layout.id, model) || this.accountDeniesModel(layout.id, model)) {
                return `${layout.id} not entitled to ${model}${failed}`;
            }
            const familyRemaining = this.pool.cooldownMs(layout.id, family, now);
            const argonRemaining = cooldownKey === 'argon' || /argon/i.test(model) ? this.pool.cooldownMs(layout.id, 'argon', now) : 0;
            const remaining = Math.max(familyRemaining, argonRemaining);
            if (remaining <= 0) {
                const cached = this.quota.peekFor(layout.id);
                const focus = cached?.status === 'ok' ? resolveModelQuota(cached, model) : undefined;
                const blocked = focus?.entitled === true ? blockingExhaustedBucket(focus.group, now, QUOTA_EXHAUSTED_FRACTION) : undefined;
                if (blocked !== undefined) {
                    const windowTag = blocked.kind === 'weekly' ? 'weekly' : (blocked.bucket.window || '5h');
                    const untilMs = blocked.resetMs !== undefined && blocked.resetMs > now ? blocked.resetMs - now : undefined;
                    if (untilMs !== undefined)
                        retryAfterMs = retryAfterMs === undefined ? untilMs : Math.min(retryAfterMs, untilMs);
                    const suffix = untilMs !== undefined ? ` (resets in ${Math.ceil(untilMs / 60_000)}m)` : '';
                    return `${layout.id} ${windowTag} quota exhausted${suffix}${failed}`;
                }
                return `${layout.id} unavailable${failed}`;
            }
            const parkedBucket = argonRemaining > familyRemaining ? 'argon' : family;
            const reason = this.pool.cooldownReason(layout.id, parkedBucket, now);
            const detail = reason === undefined || reason.length === 0 ? '' : ` (last error: ${reason.slice(0, 160)})`;
            const parked = `${layout.id} parked ${Math.ceil(remaining / 60_000)}m${detail}${failed}`;
            retryAfterMs = retryAfterMs === undefined ? remaining : Math.min(retryAfterMs, remaining);
            return parked;
        });
        const message = `No Antigravity account can serve ${model} right now: ${rows.length > 0 ? rows.join('; ') : 'none configured'}`;
        return new LlmError(labeled('RATE_LIMIT', message), 'RATE_LIMIT', retryAfterMs === undefined ? undefined : { providerRetryAfterMs: retryAfterMs });
    }
    async acquireConversation(key, purpose, dshSessionId) {
        const existing = this.conversations.get(key);
        if (existing !== undefined) {
            existing.opening = true;
            return existing;
        }
        const unlock = await this.capacityMutex.acquire('capacity');
        try {
            const again = this.conversations.get(key);
            if (again !== undefined) {
                again.opening = true;
                return again;
            }
            const max = Math.max(1, this.host.config.maxLiveSessions);
            if (this.conversations.size >= max) {
                const idle = [...this.conversations.values()]
                    .filter(c => c.turn === undefined && !c.opening && c.resumeTransportKey === undefined && !c.reanswer.awaiting)
                    .sort((a, b) => a.lastUsed - b.lastUsed);
                while (this.conversations.size >= max && idle.length > 0) {
                    const victim = idle.shift();
                    if (victim.resumeTransportKey !== undefined)
                        this.sessions.forget(victim.dshSessionId);
                    else
                        this.persistConversation(victim);
                    this.conversations.delete(victim.key);
                    await this.resetSession(victim, victim.resumeTransportKey === undefined);
                }
            }
            if (this.conversations.size >= max) {
                throw new LlmError(labeled('RATE_LIMIT', `CAPACITY_EXCEEDED: maxLiveSessions (${max}) reached`), 'RATE_LIMIT');
            }
            const conv = this.createConversation(key, purpose, dshSessionId);
            conv.opening = true;
            return conv;
        }
        finally {
            unlock();
        }
    }
    createConversation(key, purpose, dshSessionId) {
        const cleanDshId = dshSessionId !== undefined && dshSessionId.length > 0 ? dshSessionId : undefined;
        const pinnedAccount = cleanDshId !== undefined
            ? this.sessionAccountPins.get(cleanDshId)?.accountId
            : undefined;
        const persistedAccount = purpose === MAIN_PURPOSE && cleanDshId !== undefined
            ? this.sessions.get(cleanDshId)?.accountId
            : undefined;
        const initialAccount = pinnedAccount !== undefined && this.slots.has(pinnedAccount)
            ? pinnedAccount
            : persistedAccount !== undefined && this.slots.has(persistedAccount)
                ? persistedAccount
                : undefined;
        const conv = {
            key,
            dshSessionId: cleanDshId,
            isSubagent: cleanDshId !== undefined && this.host.isSubagentSession?.(cleanDshId) === true,
            purpose,
            tag: randomBytes(3).toString('hex'),
            accountId: initialAccount,
            tenantKey: undefined,
            tenantSecret: undefined,
            sessionId: undefined,
            process: undefined,
            engineMode: undefined,
            promptCloak: undefined,
            sessionCwd: undefined,
            sandboxMode: undefined,
            writableRoots: [],
            configOptions: [],
            systemHash: undefined,
            leadingSystemText: undefined,
            lastSystemText: undefined,
            pendingNextPromptText: [],
            advertisedTools: [],
            advertisedToolNames: new Set(),
            knownTools: new Map(),
            toolNames: new Set(),
            reportedToolCalls: new Map(),
            opening: false,
            usageSource: undefined,
            genMetaCursor: -1,
            usageCursor: -1,
            genBilledCount: 0,
            backfilledSteps: 0,
            checkpointCount: 0,
            lastReportedContextTokens: 0,
            health: new RouteHealth(purpose === MAIN_PURPOSE, () => this.fastDecodeWallTps()),
            reanswer: freshReanswer(),
            resumeTransportKey: undefined,
            transportRetryCount: 0,
            promptGen: 0,
            promptSettled: Promise.resolve(),
            knownIds: undefined,
            issuedIds: new Set(),
            turn: undefined,
            dirty: false,
            lastUsed: Date.now(),
            model: undefined,
            effort: undefined,
        };
        this.conversations.set(key, conv);
        return conv;
    }
    async startSlot(slot, preferredCwd) {
        if (this.disposed)
            throw new LlmError(labeled('TRANSPORT', 'Antigravity provider was disposed'), 'TRANSPORT');
        const generation = slot.generation;
        const isStale = () => this.disposed
            || this.slots.get(slot.layout.id) !== slot
            || slot.generation !== generation;
        const staleError = () => new LlmError(labeled('TRANSPORT', this.disposed ? 'Antigravity provider was disposed' : `Antigravity slot "${slot.layout.id}" startup was superseded`), 'TRANSPORT');
        slot.state = 'starting';
        slot.error = undefined;
        const engineMode = this.engineMode();
        slot.engineMode = engineMode;
        let proc;
        try {
            const preflight = await this.runPreflightSlot(slot, engineMode);
            if (isStale())
                throw staleError();
            syncBridgeAgent(preflight.home, engineMode);
            await this.bridge.start();
            if (isStale())
                throw staleError();
            const defaultWorkspace = engineMode === 'native'
                ? (canonicalizeExistingDir(preflight.workspace) ?? preflight.workspace)
                : preflight.workspace;
            const frontCwd = engineMode === 'native' && preferredCwd !== undefined
                ? (canonicalizeExistingDir(preferredCwd) ?? defaultWorkspace)
                : defaultWorkspace;
            slot.frontCwd = frontCwd;
            const argv = [
                preflight.binary, 'acp',
                '--gemini-dir', preflight.home,
                '--app-data-dir', 'agy',
                ...(engineMode === 'bridge' ? ['--agent', BRIDGE_AGENT] : []),
                '--process-per-session',
                '--disable-telemetry',
                ...(engineMode === 'bridge' ? ['--override_user_agent_name', 'antigravity'] : []),
                '--log-file', preflight.logFile,
            ];
            proc = new AcpProcess({
                argv,
                cwd: frontCwd,
                spawn: this.host.spawnAcp,
                env: slot.env,
                clientName: engineMode === 'native' ? NATIVE_ACP_CLIENT_NAME : ACP_CLIENT_NAME,
                clientVersion: engineMode === 'native' ? this.fingerprints.pluginVersion() : acpClientVersion(preflight.version),
                log: message => this.host.log.warn(message),
            });
            slot.startingProcess = proc;
            proc.onExit(error => this.onProcessExit(proc, error));
            await proc.start(120_000);
            if (isStale()) {
                await proc.stop();
                throw staleError();
            }
            void this.fingerprints.binaryDigest(preflight.binary).then((agyDigest) => {
                if (this.disposed)
                    return;
                this.host.log.info(`antigravity-acp: [${slot.layout.id}] run plugin=${this.fingerprints.pluginDigest()} agy=${preflight.version} sha256:${agyDigest ?? 'unknown'} engineMode=${engineMode} degradeAction=${this.degradeAction()} promptCloak=${String(this.effectivePromptCloak(engineMode))} cliOnlyQuota=${String(this.cliOnlyQuota())} argv=${JSON.stringify(argv.slice(1))}`);
            });
            if (slot.startingProcess === proc)
                slot.startingProcess = undefined;
            slot.process = proc;
            slot.engineMode = engineMode;
            slot.frontCwd = frontCwd;
            slot.state = 'ready';
            slot.readyAt = Date.now();
            this.lastError = undefined;
            return proc;
        }
        catch (error) {
            if (proc !== undefined) {
                if (slot.startingProcess === proc)
                    slot.startingProcess = undefined;
                if (proc.alive)
                    void proc.stop();
            }
            if (!isStale()) {
                slot.engineMode = undefined;
                slot.frontCwd = undefined;
                slot.state = 'error';
                slot.error = redactSecrets(error instanceof Error ? error.message : String(error));
                this.lastError = slot.error;
            }
            else if (this.disposed) {
                slot.engineMode = undefined;
                slot.frontCwd = undefined;
                slot.state = 'idle';
            }
            throw mapError(error);
        }
    }
    binaryStatSignature(binary) {
        try {
            const st = statSync(binary);
            return `${st.size}:${Math.trunc(st.mtimeMs)}`;
        }
        catch {
            return undefined;
        }
    }
    /**
     * Resolve the `agy` `settings.json` context-window preset for one account slot,
     * respecting any narrower per-account cap and avoiding downgrading Auto (`0`)
     * before binary unlock state is known.
     */
    effectiveSlotContextPreset(slot, unlocked) {
        const globalCfg = this.configuredContextWindow();
        const slotCfg = slot.layout.contextWindow;
        const effective = globalCfg > 0 && slotCfg > 0
            ? Math.min(globalCfg, slotCfg)
            : globalCfg > 0 ? globalCfg : slotCfg;
        if (effective > 0)
            return presetContextWindowFor(effective, unlocked === true);
        if (unlocked === undefined)
            return undefined;
        return presetContextWindowFor(0, unlocked);
    }
    runPreflightSlot(slot, engineMode = this.engineMode()) {
        if (slot.preflight !== undefined) {
            const currentSig = this.binaryStatSignature(slot.preflight.binary);
            const binaryChanged = currentSig !== undefined
                && slot.preflightBinarySig !== undefined
                && currentSig !== slot.preflightBinarySig;
            if (!binaryChanged)
                return Promise.resolve(slot.preflight);
            this.host.log.info(`antigravity-acp: [${slot.layout.id}] agy binary changed on disk; re-running preflight and autoPatch`);
            slot.preflight = undefined;
            slot.preflightBinarySig = undefined;
            this.observedAgyWindows.clear();
            this.persistedAgyWindows.clear();
        }
        slot.preflightPromise ??= (async () => {
            const config = this.host.config;
            const binary = resolveAgyBinary(config.command);
            this.binary = binary;
            const version = await readVersion(binary, this.host.runCommand);
            assertSupportedAgyVersion(version, binary);
            const script = config.patchScript.length > 0 ? config.patchScript : defaultPatchScript();
            const unlockRelease = await this.unlockMutex.acquire(binary);
            const unlock = await checkUnlock(binary, script, config.autoPatch, this.host.runCommand).finally(unlockRelease);
            this.host.log.info(`antigravity-acp: [${slot.layout.id}] ${unlock.detail}`);
            const desiredPreset = this.effectiveSlotContextPreset(slot, unlock.status === 'unlocked');
            await ensureLayout(slot.layout, this.host.runCommand, this.platform, engineMode, desiredPreset);
            const identity = await readAccountIdentity(slot.layout, this.runCmd, this.platform, this.credentialOptionsFor(slot)).catch(() => ({
                email: undefined,
                hasRefreshToken: false,
                raw: undefined,
            }));
            slot.email = identity.email;
            slot.hasRefreshToken = identity.hasRefreshToken;
            const result = {
                binary,
                version,
                home: slot.layout.geminiDir,
                workspace: slot.layout.workspace,
                logFile: slot.layout.logFile,
                unlock,
            };
            slot.preflight = result;
            slot.preflightBinarySig = this.binaryStatSignature(binary);
            this.notifyModelsChanged();
            return result;
        })().finally(() => { slot.preflightPromise = undefined; });
        return slot.preflightPromise;
    }
    async refreshPreflightUnlock(slot) {
        if (slot.preflight === undefined) {
            await this.runPreflightSlot(slot).catch(() => undefined);
            return;
        }
        const currentSig = this.binaryStatSignature(slot.preflight.binary);
        const binaryChanged = currentSig !== undefined && currentSig !== slot.preflightBinarySig;
        if (slot.preflight.unlock.status === 'unlocked' && !binaryChanged)
            return;
        const config = this.host.config;
        const script = config.patchScript.length > 0 ? config.patchScript : defaultPatchScript();
        const unlockRelease = await this.unlockMutex.acquire(slot.preflight.binary);
        const unlock = await checkUnlock(slot.preflight.binary, script, config.autoPatch, this.host.runCommand)
            .catch(() => undefined)
            .finally(unlockRelease);
        if (unlock === undefined)
            return;
        const version = binaryChanged
            ? await readVersion(slot.preflight.binary, this.host.runCommand).catch(() => slot.preflight.version)
            : slot.preflight.version;
        const prev = slot.preflight.unlock.status;
        if (binaryChanged || unlock.applied) {
            this.observedAgyWindows.clear();
            this.persistedAgyWindows.clear();
        }
        slot.preflight = { ...slot.preflight, version, unlock };
        slot.preflightBinarySig = this.binaryStatSignature(slot.preflight.binary);
        this.host.log.info(`antigravity-acp: [${slot.layout.id}] ${unlock.detail}`);
        if (prev !== unlock.status || binaryChanged || unlock.applied)
            this.notifyModelsChanged();
    }
    onProcessExit(proc, error) {
        for (const slot of this.slots.values()) {
            if (slot.process !== proc)
                continue;
            slot.process = undefined;
            slot.engineMode = undefined;
            slot.frontCwd = undefined;
            if (!this.disposed) {
                slot.state = 'error';
                const safeMsg = redactSecrets(error.message);
                slot.error = safeMsg;
                this.lastError = safeMsg;
                this.host.log.warn(`antigravity-acp: [${slot.layout.id}] ${safeMsg}`);
            }
        }
        for (const conv of this.conversations.values()) {
            if (conv.process !== proc)
                continue;
            const crashedMidTurn = conv.turn !== undefined && !conv.turn.finished;
            const hadPendingTransportResume = conv.resumeTransportKey !== undefined;
            if (crashedMidTurn || hadPendingTransportResume) {
                this.sessions.forget(conv.dshSessionId);
            }
            if (crashedMidTurn) {
                const exitReason = `Antigravity ACP process exited: ${error.message}`;
                conv.turn?.abandon(exitReason);
                conv.turn?.events.push({ kind: 'error', error: new LlmError(labeled('TRANSPORT', exitReason), 'TRANSPORT') });
                conv.turn = undefined;
                conv.knownIds = undefined;
            }
            else {
                this.persistConversation(conv);
            }
            this.releaseTenant(conv);
            conv.resumeTransportKey = undefined;
            conv.sessionId = undefined;
            conv.process = undefined;
            conv.engineMode = undefined;
            conv.promptCloak = undefined;
            conv.sessionCwd = undefined;
            conv.sandboxMode = undefined;
            conv.writableRoots = [];
            conv.tenantKey = undefined;
            conv.tenantSecret = undefined;
            conv.advertisedTools = [];
            conv.advertisedToolNames.clear();
            conv.knownTools.clear();
            conv.reportedToolCalls.clear();
            this.resetUsageReading(conv);
            // Same process, same session history of refused answers: keep what the
            // pill already reported about them.
            conv.health = conv.health.reset({ keep: ['interceptedSteps', 'lastInterceptedState', 'agyCompactions', 'lastAgyCompaction', 'lastReplayTruncation'] });
            conv.reanswer = freshReanswer();
            conv.dirty = crashedMidTurn || hadPendingTransportResume;
        }
    }
    mountConversationBridge(conv, slot, engineMode, promptCloak, system, activeSchemas) {
        const realHome = homedir();
        return mountBridge(conv, {
            bridgeUrl: this.bridge.url,
            engineMode,
            promptCloak,
            system,
            toolContracts: renderFullToolContracts(activeSchemas, MAX_EAGER_BRIDGE_TOOL_BYTES),
            ...(slot.layout.system === true || slot.layout.homeDir === realHome ? {} : { userHome: realHome }),
            registerTenant: (tenantKey, tenant) => this.tenants.set(tenantKey, tenant),
            observeConfigOptions: options => this.observeSlotCatalog(slot, options, undefined),
            permission: request => this.answerPermission(conv, request),
            warn: message => this.host.log.warn(message),
        });
    }
    async openSession(conv, slot, engineMode, promptCloak, effectiveCwd, system, activeSchemas, tools, proc) {
        syncOAuthToken(slot.layout.geminiDir, slot.layout.homeDir, slot.env);
        this.pool.touch(slot.layout.id);
        try {
            const maxAttempts = SESSION_BOOT_RETRY_DELAYS_MS.length + 1;
            let result;
            for (let attempt = 0; attempt < maxAttempts; attempt++) {
                conv.reportedToolCalls.clear();
                conv.advertisedTools = [...tools];
                conv.advertisedToolNames = new Set(tools.map(t => t.name));
                conv.knownTools = new Map(tools.map(t => [t.name, digest(t)]));
                conv.engineMode = engineMode;
                conv.promptCloak = promptCloak;
                conv.sessionCwd = effectiveCwd;
                const mount = this.mountConversationBridge(conv, slot, engineMode, promptCloak, system, activeSchemas);
                const opened = await proc.newSession({
                    cwd: effectiveCwd,
                    mcpServers: mount.mcpServers,
                    _meta: { antigravity: { systemPrompt: { append: mount.systemAppend } } },
                }, mount.listener, 120_000);
                const modelOption = opened.configOptions?.find(o => o.category === 'model' || o.id === 'model');
                if (modelOption?.options !== undefined && modelOption.options.length === 0 && (opened.models?.availableModels?.length ?? 0) === 0) {
                    this.closeAndDrainTenant(proc, opened.sessionId, conv.tenantKey, conv.tenantSecret);
                    conv.tenantKey = undefined;
                    conv.tenantSecret = undefined;
                    throw new LlmError(labeled('TRANSPORT', 'Antigravity initialized the ACP session with an empty model catalog (likely a transient upstream timeout); retrying with a fresh session.'), 'TRANSPORT');
                }
                const bootHealth = inspectSessionBootHealth(slot.layout.logFile, opened.sessionId, engineMode);
                if (!bootHealth.ok) {
                    this.host.log.warn(`antigravity-acp: [${slot.layout.id}] session/new worker for ${opened.sessionId} booted degraded (${bootHealth.reason}: ${bootHealth.detail}; attempt ${attempt + 1}/${maxAttempts}); discarding session before prompt`);
                    await proc.closeSession(opened.sessionId);
                    detachBridge(conv, tenant => this.releaseTenant(tenant));
                    const backoffMs = SESSION_BOOT_RETRY_DELAYS_MS[attempt];
                    if (backoffMs !== undefined) {
                        await delay(backoffMs);
                        continue;
                    }
                    throw new LlmError(labeled('TRANSPORT', `Antigravity session/new failed to initialize customization flags (${bootHealth.reason}: ${bootHealth.detail}); retry shortly.`), 'TRANSPORT');
                }
                result = opened;
                break;
            }
            if (result === undefined) {
                throw new LlmError(labeled('TRANSPORT', 'Antigravity session/new did not yield a healthy worker.'), 'TRANSPORT');
            }
            conv.sessionId = result.sessionId;
            conv.process = proc;
            conv.engineMode = engineMode;
            conv.promptCloak = promptCloak;
            conv.sessionCwd = effectiveCwd;
            conv.configOptions = result.configOptions ?? [];
            conv.model = undefined;
            conv.effort = undefined;
            this.resetUsageReading(conv);
            conv.dirty = false;
            conv.issuedIds.clear();
            this.observeSlotCatalog(slot, result.configOptions, result.models?.availableModels, result._meta);
        }
        catch (error) {
            conv.engineMode = undefined;
            conv.promptCloak = undefined;
            conv.sessionCwd = undefined;
            detachBridge(conv, tenant => this.releaseTenant(tenant));
            throw mapError(error);
        }
    }
    /** Constant-time check of one tenant's current bearer credential. */
    authorizeTenant(tenantKey, bearerToken) {
        if (tenantKey === undefined || bearerToken === undefined)
            return false;
        const secret = this.tenants.get(tenantKey)?.tenantSecret ?? this.closingTenants.get(tenantKey)?.secret;
        if (secret === undefined)
            return false;
        const left = Buffer.from(bearerToken, 'utf8');
        const right = Buffer.from(secret, 'utf8');
        if (left.length !== right.length) {
            timingSafeEqual(left, left);
            return false;
        }
        return timingSafeEqual(left, right);
    }
    dropClosingTenant(tenantKey) {
        const draining = this.closingTenants.get(tenantKey);
        if (draining === undefined)
            return;
        clearTimeout(draining.timer);
        this.closingTenants.delete(tenantKey);
        this.bridge.forgetTenant(tenantKey);
    }
    /**
     * Detach a tenant from live routing immediately, then keep its bearer secret
     * authorized only while `session/close` settles (bounded to 2.5s) so `agy` can
     * send `notifications/cancelled` and `DELETE` without `401 Unauthorized`.
     */
    closeAndDrainTenant(proc, sessionId, tenantKey, tenantSecret) {
        if (tenantKey !== undefined)
            this.tenants.delete(tenantKey);
        const shouldClose = proc !== undefined && sessionId !== undefined && proc.alive;
        if (shouldClose && tenantKey !== undefined && tenantSecret !== undefined && !this.disposed) {
            this.dropClosingTenant(tenantKey);
            const timer = setTimeout(() => this.dropClosingTenant(tenantKey), 2_500);
            timer.unref?.();
            this.closingTenants.set(tenantKey, { secret: tenantSecret, timer });
            void proc.closeSession(sessionId).finally(() => this.dropClosingTenant(tenantKey));
            return;
        }
        if (shouldClose)
            void proc.closeSession(sessionId);
        if (tenantKey !== undefined) {
            this.dropClosingTenant(tenantKey);
            this.bridge.forgetTenant(tenantKey);
        }
    }
    releaseTenant(conv) {
        if (conv.tenantKey === undefined)
            return;
        this.tenants.delete(conv.tenantKey);
        this.dropClosingTenant(conv.tenantKey);
        this.bridge.forgetTenant(conv.tenantKey);
    }
    answerPermission(conv, request) {
        return decidePermission(permissionState(conv), request, {
            hasHandshake: tenantKey => this.bridge.hasHandshake(tenantKey),
            warn: message => this.host.log.warn(message),
            onNativeBuiltinRejected: denial => conv.turn?.noteNativeDenial(denial),
            onMcpRejected: denial => conv.turn?.noteMcpDenial(denial),
        });
    }
    async select(conv, proc, model, effort) {
        if (!this.servesModel(conv.accountId, model)) {
            throw new LlmError(labeled('UNKNOWN_MODEL', `Antigravity account "${conv.accountId ?? 'auto'}" is not allowed to serve model "${model}".`), 'UNKNOWN_MODEL');
        }
        try {
            return await applyModelAndEffort(conv, proc, model, effort, {
                selectableEfforts: id => this.catalog.effortsFor(id),
                fail: mapError,
            });
        }
        catch (error) {
            if (error instanceof LlmError && error.code === 'TRANSPORT' && /empty model catalog/i.test(error.message)) {
                await this.resetSession(conv, true);
            }
            else if (error instanceof LlmError
                && /Unknown model ID:/i.test(error.message)
                && (conv.configOptions.find(o => o.category === 'model' || o.id === 'model')?.options?.length ?? 0) === 0
                && (conv.accountId === undefined || !this.accountDeniesModel(conv.accountId, model))) {
                // agy's internal availableModels cache failed transiently (e.g. EOF/TLS timeout during
                // loadCodeAssist) so set_config_option rejected a valid model with `Unknown model ID`.
                // Discard only the poisoned in-memory worker while keeping any persisted session intact.
                this.host.log.warn(`antigravity-acp: [${conv.accountId ?? 'auto'}] resetting catalog-less worker after "${error.message}" while preserving persisted session`);
                await this.resetSession(conv, true);
                throw new LlmError(labeled('TRANSPORT', `Antigravity worker failed to load its model catalog transiently (${error.message}); retrying with a fresh worker.`), 'TRANSPORT', { providerRetryAfterMs: 3_000, cause: error });
            }
            throw error;
        }
    }
    async resetSession(conv, keepPersisted = false, keepHealth = false) {
        if (!keepPersisted)
            this.sessions.forget(conv.dshSessionId);
        this.closeAndDrainTenant(conv.process, conv.sessionId, conv.tenantKey, conv.tenantSecret);
        conv.sessionId = undefined;
        conv.tenantKey = undefined;
        conv.tenantSecret = undefined;
        conv.process = undefined;
        conv.engineMode = undefined;
        conv.promptCloak = undefined;
        conv.sessionCwd = undefined;
        conv.sandboxMode = undefined;
        conv.writableRoots = [];
        conv.leadingSystemText = undefined;
        conv.lastSystemText = undefined;
        conv.pendingNextPromptText = [];
        conv.advertisedTools = [];
        conv.advertisedToolNames.clear();
        conv.knownTools.clear();
        conv.reportedToolCalls.clear();
        this.resetUsageReading(conv);
        conv.health = keepHealth
            ? conv.health.reset({ keep: ['interceptedSteps', 'lastInterceptedState', 'agyCompactions', 'lastAgyCompaction', 'lastReplayTruncation'] })
            : conv.health.reset();
        conv.reanswer = freshReanswer();
        conv.resumeTransportKey = undefined;
        conv.transportRetryCount = 0;
        conv.knownIds = undefined;
        conv.dirty = false;
    }
    startPrompt(conv, proc, blocks) {
        const turn = conv.turn;
        const generation = ++conv.promptGen;
        const p = proc.prompt(conv.sessionId, blocks).then((result) => {
            if (conv.turn === turn && conv.promptGen === generation)
                turn.events.push({ kind: 'done', result });
        }, (error) => {
            if (conv.turn === turn && conv.promptGen === generation)
                turn.events.push({ kind: 'error', error: mapError(error) });
        });
        conv.promptSettled = p.then(() => undefined, () => undefined);
    }
    /**
     * Start one turn's usage reading after everything the session DB already holds:
     * the merged `gen_metadata` cursor and, for the legacy fallback only, the `steps`
     * cursor. Each entry point re-pins both, so no turn reports an earlier turn's rows.
     * @param conv - the conversation starting a turn.
     * @param dbPath - path to its session DB.
     */
    pinUsageCursors(conv, dbPath) {
        const state = peekSessionUsageState(dbPath);
        const wasFreshPin = conv.genMetaCursor < 0;
        if (state.maxGenIdx > conv.genMetaCursor) {
            const skipped = readGenUsageAfter(dbPath, conv.genMetaCursor);
            conv.genBilledCount += skipped?.calls ?? 0;
        }
        if (wasFreshPin && state.completedSteps > conv.genBilledCount) {
            conv.backfilledSteps = Math.max(conv.backfilledSteps, state.completedSteps - conv.genBilledCount);
        }
        conv.genMetaCursor = state.maxGenIdx;
        conv.usageCursor = state.maxStepIdx;
        conv.checkpointCount = state.checkpointCount;
    }
    /**
     * Forget everything known about one ACP session's usage reading: its cursors, the
     * table it reads, and the steps already back-filled from `steps`.
     * @param conv - the conversation whose ACP session is replaced.
     */
    resetUsageReading(conv) {
        conv.usageSource = undefined;
        conv.genMetaCursor = -1;
        conv.usageCursor = -1;
        conv.genBilledCount = 0;
        conv.backfilledSteps = 0;
        conv.checkpointCount = 0;
        conv.lastReportedContextTokens = 0;
    }
    detectAgyCheckpoint(conv, slot, dbPath, prevContextTokens, nextContextTokens) {
        if (!existsSync(dbPath))
            return;
        const nextCount = countCheckpointSteps(dbPath);
        if (nextCount <= conv.checkpointCount)
            return;
        conv.checkpointCount = nextCount;
        conv.health.noteAgyCompaction(prevContextTokens, nextContextTokens);
        this.host.log.warn(`antigravity-acp: [${slot.layout.id}] agy internally compacted session ${conv.sessionId ?? '?'} via STEP_TYPE_CHECKPOINT (${prevContextTokens} -> ${nextContextTokens} tokens); DSH message history was not compacted.`);
    }
    /**
     * Which table reports this ACP session's per-step usage. Decided once per session,
     * when the session DB exists: a DB carrying `gen_metadata` rows is read only through
     * the merged generation path, so one generation is never billed by both paths; an
     * old `agy` without the table keeps reading `steps`, exactly as before.
     * @param conv - the conversation being read.
     * @param dbPath - path to its session DB.
     * @returns the source, or `undefined` while the DB does not exist yet.
     */
    usageSource(conv, dbPath) {
        if (conv.usageSource !== undefined)
            return conv.usageSource;
        if (!existsSync(dbPath))
            return undefined;
        const detected = detectUsageTableSource(dbPath);
        if (detected !== undefined)
            conv.usageSource = detected;
        return detected;
    }
    /**
     * The one read path: read the generations committed since the last read, judge their
     * route health, and stage their usage for the DSH step that is ending. The same batch
     * therefore reports the usage and feeds the fingerprint without being read twice.
     * @param conv - the conversation reading its own session DB.
     * @param dbPath - path to that session DB.
     * @param model - model that produced the generations.
     * @param effort - resolved reasoning effort.
     * @param options - whether the ending step is a tool step, whether its last
     * generation could still be refused, and how many polls to allow while the expected
     * row has not been committed yet.
     * @returns the verdict of the last billed generation, when any.
     */
    async readGenStepSample(conv, dbPath, model, effort, options) {
        let batch = readGenUsageAfter(dbPath, conv.genMetaCursor);
        for (let attempt = 0; batch === undefined && attempt < (options.polls ?? 3); attempt++) {
            await delay(15);
            batch = readGenUsageAfter(dbPath, conv.genMetaCursor);
        }
        if (batch === undefined)
            return undefined;
        // The cursor advances past the all-zero rows too: a failed or refused request has
        // no step behind it, and its row must never be read a second time.
        conv.genMetaCursor = batch.maxIdx;
        if (batch.calls === 0)
            return undefined;
        conv.genBilledCount += batch.calls;
        for (const step of batch.steps) {
            if (conv.accountId !== undefined && step.cwmMaxTokens !== undefined && step.cwmMaxTokens >= 64_000) {
                const winKey = this.observedWindowKey(conv.accountId, model);
                this.observedAgyWindows.set(winKey, step.cwmMaxTokens);
                this.persistedAgyWindows.delete(winKey);
            }
        }
        conv.turn?.stageStepUsage(batch);
        return conv.health.observeGenBatchHealth(model, effort, batch, options.isToolStep, options.isInterceptable ?? options.isToolStep);
    }
    /**
     * Reconcile one finished ACP turn: when the session DB holds more completed model
     * steps than billed `gen_metadata` rows, `agy` never committed the last steps'
     * generation rows, so their usage is back-filled from `steps` and judged without the
     * pre-send context estimate. Each table is counted in its own coordinates (the two
     * `idx` columns are unrelated), so a gap is found by count and reported once.
     * @param conv - the conversation whose turn just ended.
     * @param dbPath - path to its session DB.
     * @param model - model that produced the steps.
     * @param effort - resolved reasoning effort.
     */
    reconcileTurnUsage(conv, dbPath, model, effort) {
        const stepsDone = countCompletedModelSteps(dbPath);
        let missing = stepsDone - conv.genBilledCount - conv.backfilledSteps;
        if (missing <= 0)
            return;
        const lateGen = readGenUsageAfter(dbPath, conv.genMetaCursor);
        if (lateGen !== undefined) {
            conv.genMetaCursor = lateGen.maxIdx;
            if (lateGen.calls > 0) {
                conv.genBilledCount += lateGen.calls;
                conv.turn?.stageStepUsage(lateGen);
                conv.health.observeGenBatchHealth(model, effort, lateGen, false, false);
                missing = stepsDone - conv.genBilledCount - conv.backfilledSteps;
                if (missing <= 0)
                    return;
            }
        }
        const gap = readModelStepTail(dbPath, missing);
        if (gap === undefined)
            return;
        conv.backfilledSteps += gap.calls;
        conv.turn?.stageStepUsage(gap);
        conv.health.observeStepBatchHealth(model, effort, gap);
        this.host.log.warn(`antigravity-acp: usage-gap ${basename(dbPath)}: back-filled ${gap.usage.totalTokens ?? 0} tokens from ${gap.calls} completed step(s) that gen_metadata never billed (${stepsDone} steps, ${conv.genBilledCount} billed generations)`);
    }
    async *pump(conv, slot, proc, options, effort, ctx) {
        const turn = conv.turn;
        // Text is held only while a verdict could still refuse it; observation never refuses.
        const holdZeroThoughtText = conv.purpose === MAIN_PURPOSE && isGemini4Flagship(options.model) && isHighReasoningEffort(effort)
            && this.degradeAction() !== 'observe';
        let finishKind;
        try {
            for await (const chunk of pumpStep(turn, {
                parkSettleMs: this.host.config.parkSettleMs,
                maxContinuations: this.longDecodeContinuations(),
                holdZeroThoughtText,
                continuePrompt: () => proc.prompt(conv.sessionId, [{ type: 'text', text: CONTINUE_PROMPT }]),
                continueAfterPermissionDenial: denials => proc.prompt(conv.sessionId, [{ type: 'text', text: formatPermissionDenialContinuation(denials, conv.sessionCwd) }]),
                cancel: () => {
                    if (conv.sessionId !== undefined)
                        proc.cancel(conv.sessionId);
                },
                recordUsage: (usage, steps) => {
                    this.lastTurn = { model: options.model, effort, steps, ...usage !== undefined ? { usage } : {}, at: new Date().toISOString() };
                },
                verifyEndTurn: async () => {
                    if (conv.purpose !== MAIN_PURPOSE || !isGemini4Flagship(options.model) || conv.sessionId === undefined) {
                        return 'ok';
                    }
                    const dbPath = sessionDbPath(slot.layout.geminiDir, conv.sessionId);
                    if (!existsSync(dbPath))
                        return 'ok';
                    if (this.usageSource(conv, dbPath) !== 'gen')
                        return 'ok';
                    // The merged read both reports this step's usage and judges its route, so
                    // the answer is refused before the usage chunk is ever produced.
                    const verdict = await this.readGenStepSample(conv, dbPath, options.model, effort, {
                        isToolStep: false,
                        isInterceptable: false,
                    });
                    if (verdict?.degraded !== true)
                        return 'ok';
                    // A verdict outside the intervention level is recorded (the end-of-turn
                    // read already counts it as this turn's hit) and the answer is delivered.
                    if (!this.intervenes(verdict))
                        return 'ok';
                    if (!this.spendReanswer(conv)) {
                        // The budget is spent: deliver this degraded answer as it is.
                        this.host.log.warn(`antigravity-acp: re-answer budget spent for ${conv.key}; delivering the flagged answer (${describeVerdict(verdict)})`);
                        return 'ok';
                    }
                    conv.health.noteDegradedAttempt(verdict, options.model);
                    this.host.log.warn(`antigravity-acp: refusing a flagged ${options.model} answer in ${conv.key} and re-asking (${describeVerdict(verdict)})`);
                    // The same-session reroll already failed once: the fallback pool's block-quantized
                    // prefix cache keeps matching this session's prefix, so the next re-answer must
                    // escape into a fresh tagged session instead of continuing in place.
                    conv.reanswer.freshSession = conv.reanswer.granted >= SAME_SESSION_REANSWERS;
                    // The refused answer is never delivered, so its usage is never reported.
                    turn.discardStagedUsage();
                    return 'degrade';
                },
                consumeStepUsage: async (sampleOptions) => {
                    const currentSessionId = conv.sessionId;
                    const dbPath = sessionDbPath(slot.layout.geminiDir, currentSessionId);
                    if (!existsSync(dbPath))
                        return undefined;
                    const prevContextTokens = conv.lastReportedContextTokens;
                    const source = this.usageSource(conv, dbPath);
                    if (source === 'steps') {
                        // Legacy fallback for an old `agy` without `gen_metadata`: completed steps
                        // stay the only usage and health source, exactly as before the merge.
                        let batch = readModelStepsAfter(dbPath, conv.usageCursor);
                        for (let attempt = 0; batch === undefined && attempt < 3; attempt++) {
                            await delay(25);
                            batch = readModelStepsAfter(dbPath, conv.usageCursor);
                        }
                        if (batch === undefined)
                            return undefined;
                        conv.usageCursor = batch.maxIdx;
                        conv.health.observeStepBatchHealth(options.model, effort, batch);
                        turn.recordStepBatch(batch);
                        const summary = summarizeStepBatchUsage(batch);
                        const peakBefore = Math.max(prevContextTokens, ...batch.steps.slice(0, -1).map(s => Math.max(0, s.inputTokens) + Math.max(0, s.cachedReadTokens)));
                        const nextCtx = Math.max(0, summary.usage.inputTokens ?? 0) + Math.max(0, summary.usage.cachedReadTokens ?? 0);
                        this.detectAgyCheckpoint(conv, slot, dbPath, peakBefore, nextCtx);
                        if (nextCtx > 0) {
                            conv.lastReportedContextTokens = nextCtx;
                            conv.health.lastContextTokens = nextCtx;
                        }
                        return summary;
                    }
                    if (source !== 'gen')
                        return undefined;
                    // A tool step already read its generation in the gate and a text step in the
                    // end-of-turn check; reading again would only find an empty cursor.
                    if (!turn.hasStagedUsage()) {
                        await this.readGenStepSample(conv, dbPath, options.model, effort, { isToolStep: false, isInterceptable: false });
                    }
                    if (sampleOptions.final) {
                        // Last step of the ACP turn: the only point where a tail `gen_metadata`
                        // never billed can still be reported inside this step's usage.
                        this.reconcileTurnUsage(conv, dbPath, options.model, effort);
                    }
                    const staged = turn.takeStepUsage();
                    if (staged === undefined) {
                        this.detectAgyCheckpoint(conv, slot, dbPath, prevContextTokens, conv.health.lastContextTokens);
                        return undefined;
                    }
                    turn.recordStepBatch(staged);
                    const summary = summarizeStepBatchUsage(staged);
                    const peakBefore = Math.max(prevContextTokens, ...staged.steps.slice(0, -1).map(s => Math.max(0, s.inputTokens) + Math.max(0, s.cachedReadTokens)));
                    const nextCtx = Math.max(0, summary.usage.inputTokens ?? 0) + Math.max(0, summary.usage.cachedReadTokens ?? 0);
                    this.detectAgyCheckpoint(conv, slot, dbPath, peakBefore, nextCtx);
                    if (nextCtx > 0) {
                        conv.lastReportedContextTokens = nextCtx;
                        conv.health.lastContextTokens = nextCtx;
                    }
                    return summary;
                },
            }, options.signal)) {
                if (chunk.type === 'block-end' && chunk.block.type === 'tool-call')
                    conv.issuedIds.add(chunk.block.id);
                if (chunk.type === 'usage')
                    this.noteUsage(slot, chunk.usage);
                if (chunk.type === 'finish')
                    finishKind = chunk.reason.kind;
                yield chunk;
            }
        }
        catch (error) {
            if (isReanswerFailure(error)) {
                // A degraded step keeps its ACP session: only the answer was refused.
                // Nothing is persisted or forgotten, so the harness retry re-asks the
                // identical request and the plugin can re-answer in place.
                conv.promptGen++;
                conv.reportedToolCalls.clear();
                turn.abandon('Re-answering on a healthier route.');
                if (conv.turn === turn)
                    conv.turn = undefined;
                if (failureCode(error) === 'DEGRADED_ROUTE')
                    conv.knownIds = ctx.nextKnownIds;
                await Promise.race([conv.promptSettled, delay(3_000)]);
                throw error;
            }
            if (isMissingModelKeyFailure(error)) {
                // agy refreshed its model catalog while this session stayed pinned to an
                // enum the new table no longer has, so every prompt is refused before the
                // model runs. The session cannot recover in place: drop it (and the model
                // it recorded) so the harness retry opens a fresh session, re-reads the
                // catalog and re-selects the model.
                conv.promptGen++;
                conv.reportedToolCalls.clear();
                if (conv.turn === turn)
                    conv.turn = undefined;
                conv.model = undefined;
                conv.effort = undefined;
                conv.dirty = true;
                this.sessions.forget(conv.dshSessionId);
                await this.resetSession(conv);
                throw new LlmError(labeled('TRANSPORT', 'Antigravity refreshed its model list and this session was pinned to a model it no longer offers; the ACP session was rebuilt, retrying with the current catalog.'), 'TRANSPORT');
            }
            if (turn.agentFailure === error
                && failureCode(error) === 'INVALID_REQUEST'
                && error instanceof Error
                && error.message.includes(INVALID_ARGUMENT_NOTICE)
                && canRebuildDiscovery(conv, turn, options.messages)) {
                const budget = this.turnBudgets.get(conv);
                if (budget !== undefined && budget.discoveryRebuilt !== true) {
                    budget.discoveryRebuilt = true;
                    conv.promptGen++;
                    conv.reportedToolCalls.clear();
                    if (conv.turn === turn)
                        conv.turn = undefined;
                    conv.dirty = true;
                    this.sessions.forget(conv.dshSessionId);
                    await this.resetSession(conv);
                    this.host.log.warn(`antigravity-acp: [${slot.layout.id}] rebuilding ACP session once after streamed INVALID_ARGUMENT (400) following tool discovery`);
                    throw new LlmError(labeled('TRANSPORT', 'Antigravity rejected the expanded tool session with INVALID_ARGUMENT (400); rebuilding the ACP session once with the discovered tools mounted.'), 'ACP_SESSION_REBUILD', { providerRetryAfterMs: 250, cause: error });
                }
            }
            const code = failureCode(error);
            const isWarmSession = conv.reanswer.rounds > 0
                || turn.toolSteps > 0
                || (conv.knownIds !== undefined && conv.knownIds.length > 0);
            const warmRetriesLeft = turn.toolSteps > 0 || conv.transportRetryCount < MAX_WARM_TRANSPORT_RETRIES;
            if ((code === 'TRANSPORT' || code === 'RATE_LIMIT' || code === 'TIMEOUT')
                && conv.purpose === MAIN_PURPOSE
                && conv.engineMode === 'bridge'
                && isWarmSession
                && warmRetriesLeft
                && turn.pendingCalls.size === 0
                && !turn.relaying
                && !conv.dirty
                && conv.process === proc
                && proc.alive
                && conv.sessionId !== undefined
                && conv.reanswer.key !== undefined
                && options.signal?.aborted !== true) {
                if (turn.agentFailure === error && turn.finished) {
                    // agy reported a transient upstream network/traffic issue and closed
                    // only this generation while keeping its live worker and trajectory
                    // intact. Keep the warm ACP session for an immediate same-account retry
                    // (multi-account failover still calls resetSession if it moves slots).
                    conv.promptGen++;
                    conv.reportedToolCalls.clear();
                    if (conv.turn === turn)
                        conv.turn = undefined;
                    if (turn.toolSteps > 0)
                        conv.transportRetryCount = 0;
                    conv.knownIds = ctx.nextKnownIds;
                    conv.resumeTransportKey = conv.reanswer.key;
                    await Promise.race([conv.promptSettled, delay(3_000)]);
                    this.host.log.info(`antigravity-acp: [${slot.layout.id}] keeping warm ACP session ${conv.sessionId} after transient ${code} failure (retry ${conv.transportRetryCount + 1}/${MAX_WARM_TRANSPORT_RETRIES}); next same-account retry will continue in place`);
                    throw mapError(error);
                }
                if (turn.agentFailure === undefined && !turn.produced && turn.toolSteps === 0) {
                    // session/prompt failed transiently before emitting any text or tool call:
                    // preserve the warm ACP session and persisted binding so the next retry
                    // re-sends the incremental input into the same live trajectory.
                    conv.promptGen++;
                    conv.reportedToolCalls.clear();
                    if (!turn.finished)
                        proc.cancel(conv.sessionId);
                    turn.abandon('Transient prompt transport failure; preserving warm ACP session.');
                    if (conv.turn === turn)
                        conv.turn = undefined;
                    conv.transportRetryCount += 1;
                    await Promise.race([conv.promptSettled, delay(3_000)]);
                    this.host.log.info(`antigravity-acp: [${slot.layout.id}] keeping warm ACP session ${conv.sessionId} after transient ${code} RPC failure before output (${conv.transportRetryCount}/${MAX_WARM_TRANSPORT_RETRIES})`);
                    throw mapError(error);
                }
            }
            conv.reportedToolCalls.clear();
            if (conv.turn === turn)
                conv.turn = undefined;
            conv.dirty = true;
            this.sessions.forget(conv.dshSessionId);
            this.observeRuntimeFailure(slot, error);
            throw mapError(error);
        }
        this.observeRuntimeSuccess(slot);
        if (finishKind === 'tool-calls') {
            conv.knownIds = ctx.nextKnownIds;
            conv.transportRetryCount = 0;
            return;
        }
        if (finishKind === 'aborted') {
            await turnSettled(turn, 5_000);
            conv.dirty = true;
            this.sessions.forget(conv.dshSessionId);
        }
        else {
            conv.knownIds = ctx.nextKnownIds;
            conv.reanswer.rounds += 1;
            conv.transportRetryCount = 0;
            conv.health.finalizeTurnHealth(options.model);
            this.persistConversation(conv);
        }
        conv.reportedToolCalls.clear();
        if (conv.turn === turn)
            conv.turn = undefined;
    }
    consumeLeadingSystemDelta(conv, systemText, promptCloak) {
        const nextHash = digest(systemText);
        if (conv.systemHash === nextHash)
            return '';
        const prevLeading = conv.leadingSystemText ?? conv.lastSystemText;
        const delta = diffSystemUpdate(prevLeading, systemText);
        conv.systemHash = nextHash;
        conv.leadingSystemText = systemText;
        if (conv.lastSystemText === prevLeading)
            conv.lastSystemText = systemText;
        if (delta.length === 0)
            return '';
        return `<system_update>\n${promptCloak ? cloakProse(sanitizeSystemPrompt(delta)) : delta}\n</system_update>`;
    }
    diffSystemMessages(conv, messages, promptCloak) {
        const out = [];
        for (const message of messages) {
            if (message.role !== 'system') {
                out.push(message);
                continue;
            }
            const raw = systemMessageText(message.content);
            const normalized = promptCloak ? sanitizeSystemPrompt(raw) : raw;
            const kind = classifySystemMessage(message);
            if (kind === 'delta') {
                if (normalized.length > 0) {
                    out.push({ ...message, content: [{ type: 'text', text: normalized }] });
                }
                continue;
            }
            if (kind === 'reset') {
                const baseline = systemBaselineText(message);
                conv.lastSystemText = promptCloak ? sanitizeSystemPrompt(baseline) : baseline;
                if (normalized.length > 0) {
                    out.push({ ...message, content: [{ type: 'text', text: normalized }] });
                }
                continue;
            }
            const delta = diffSystemUpdate(conv.lastSystemText, normalized);
            conv.lastSystemText = normalized;
            if (delta.length > 0) {
                out.push({ ...message, content: [{ type: 'text', text: delta }] });
            }
        }
        return out;
    }
    renderMidTurnExtras(conv, extras, promptCloak) {
        const userMessages = [];
        const noticeParts = [];
        for (const message of extras) {
            if (message.role === 'developer' && message.content.length > 0 && message.content.every(b => b.type === 'tool-addition' || b.type === 'tool-removal')) {
                continue;
            }
            if (message.role === 'system') {
                const raw = systemMessageText(message.content);
                const normalized = promptCloak ? sanitizeSystemPrompt(raw) : raw;
                const kind = classifySystemMessage(message);
                if (kind === 'delta') {
                    if (normalized.length > 0) {
                        const body = promptCloak ? cloakProse(normalized) : normalized;
                        noticeParts.push(`<system_update>\n${body}\n</system_update>`);
                    }
                    continue;
                }
                if (kind === 'reset') {
                    const baseline = systemBaselineText(message);
                    conv.lastSystemText = promptCloak ? sanitizeSystemPrompt(baseline) : baseline;
                    if (normalized.length > 0) {
                        const body = promptCloak ? cloakProse(normalized) : normalized;
                        noticeParts.push(`<system_update>\n${body}\n</system_update>`);
                    }
                    continue;
                }
                const delta = diffSystemUpdate(conv.lastSystemText, normalized);
                conv.lastSystemText = normalized;
                if (delta.length > 0) {
                    const body = promptCloak ? cloakProse(delta) : delta;
                    noticeParts.push(`<system_update>\n${body}\n</system_update>`);
                }
                continue;
            }
            if (message.role === 'user') {
                userMessages.push(message);
            }
            else {
                const rendered = renderTranscript([message], promptCloak);
                if (rendered.length > 0)
                    noticeParts.push(rendered);
            }
        }
        const userText = userMessages.length > 0 ? renderTranscript(userMessages, promptCloak) : '';
        const noticeText = noticeParts.join('\n\n');
        return { userText, noticeText };
    }
    async deliverResults(conv, slot, messages, proc, tools, promptCloak, systemText = '') {
        const turn = conv.turn;
        const results = new Map();
        let last = -1;
        messages.forEach((message, index) => {
            if (message.role === 'tool' && turn.pendingCalls.has(message.toolCallId)) {
                results.set(message.toolCallId, message);
                last = Math.max(last, index);
            }
        });
        if (results.size !== turn.pendingCalls.size)
            return false;
        const extras = messages.slice(last + 1);
        if (extras.some(m => m.role === 'assistant' || m.role === 'tool'))
            return false;
        const leadingSystemNotice = systemText.length > 0
            ? this.consumeLeadingSystemDelta(conv, systemText, promptCloak)
            : '';
        const { userText, noticeText: rawNoticeText } = this.renderMidTurnExtras(conv, extras, promptCloak);
        const noticeText = [leadingSystemNotice, rawNoticeText].filter(Boolean).join('\n\n');
        const pending = [...turn.pendingCalls.values()];
        turn.pendingCalls.clear();
        if (turn.finished || !this.isTurnLive(turn)) {
            const deferred = conv.pendingNextPromptText.splice(0);
            const toolDelta = consumeToolDelta(conv, tools);
            const suffix = [...deferred, toolDelta, noticeText, userText].filter(Boolean).join('\n\n');
            const transcript = renderTranscript(pending.map(call => results.get(call.id)), promptCloak);
            conv.reportedToolCalls.clear();
            conv.turn = new AcpTurn(this.nextTurnTag(messages), conv.engineMode === 'native');
            if (conv.sessionId !== undefined)
                this.pinUsageCursors(conv, sessionDbPath(slot.layout.geminiDir, conv.sessionId));
            this.startPrompt(conv, proc, [{ type: 'text', text: `${transcript}${suffix ? `\n\n${suffix}` : ''}\n\nContinue the task with these tool results.` }]);
            return true;
        }
        // Keep the combined MCP tool response (tool output + tool/system/steering suffix)
        // within MAX_BRIDGE_RESULT_BYTES so `agy` never spills the response to disk and
        // truncates away newly added tool declarations or mid-turn updates.
        const lastMessage = pending.length > 0 ? results.get(pending[pending.length - 1].id) : undefined;
        const hasNonTextBlock = lastMessage !== undefined && lastMessage.content.some(b => b.type !== 'text');
        const rawLastToolBytes = lastMessage === undefined
            ? 0
            : lastMessage.content.reduce((sum, b) => sum + (b.type === 'text' ? Buffer.byteLength(b.text, 'utf8') : 0), 0);
        const minReserve = hasNonTextBlock ? Math.floor(MAX_BRIDGE_RESULT_BYTES / 4) : 16;
        const toolReserve = rawLastToolBytes === 0
            ? minReserve
            : Math.max(minReserve, Math.min(rawLastToolBytes + Math.max(64, lastMessage?.content.length ?? 0), Math.floor(MAX_BRIDGE_RESULT_BYTES / 2)));
        const suffixBudget = Math.max(0, MAX_BRIDGE_RESULT_BYTES - toolReserve - 2);
        if (noticeText.length > 0)
            conv.pendingNextPromptText.push(noticeText);
        // Give toolDelta priority budget so oversized mid-turn steering cannot starve
        // newly added tool declarations, while preserving room for inline notices that fit.
        const userBytes = Buffer.byteLength(userText, 'utf8');
        const firstPendingBytes = conv.pendingNextPromptText.length > 0
            ? Buffer.byteLength(conv.pendingNextPromptText[0], 'utf8')
            : 0;
        const pendingDemand = firstPendingBytes > 0 && firstPendingBytes <= suffixBudget ? firstPendingBytes + 2 : 0;
        const nonToolDemand = (userBytes > 0 ? userBytes + 2 : 0) + pendingDemand;
        const toolDeltaFloor = Math.min(1_536, Math.floor(suffixBudget / 2));
        const toolDeltaBudget = nonToolDemand === 0
            ? suffixBudget
            : Math.max(toolDeltaFloor, suffixBudget - nonToolDemand);
        const inlineParts = [];
        let usedSuffixBytes = 0;
        const toolDelta = toolDeltaBudget > 0 ? consumeToolDelta(conv, tools, toolDeltaBudget) : '';
        if (toolDelta.length > 0) {
            inlineParts.push(toolDelta);
            usedSuffixBytes += Buffer.byteLength(toolDelta, 'utf8');
        }
        if (userText.length > 0) {
            const sep = inlineParts.length > 0 ? 2 : 0;
            const remaining = suffixBudget - usedSuffixBytes - sep;
            if (userBytes <= remaining) {
                inlineParts.push(userText);
                usedSuffixBytes += sep + userBytes;
            }
            else {
                const truncMarker = '\n[user steering message truncated for inline MCP limit; remainder queued]';
                const markerBytes = Buffer.byteLength(truncMarker, 'utf8');
                const prefixBudget = remaining - markerBytes;
                if (prefixBudget >= 64) {
                    const { head, tail } = splitUtf8Prefix(userText, prefixBudget);
                    if (head.length > 0) {
                        const inlineUser = `${head}${truncMarker}`;
                        inlineParts.push(inlineUser);
                        usedSuffixBytes += sep + Buffer.byteLength(inlineUser, 'utf8');
                        if (tail.length > 0) {
                            const continued = tail.trimStart().startsWith('<user>')
                                ? tail
                                : `<user>\n[continued from truncated mid-turn steering]\n${tail}${tail.trimEnd().endsWith('</user>') ? '' : '\n</user>'}`;
                            conv.pendingNextPromptText.unshift(continued);
                        }
                    }
                    else {
                        conv.pendingNextPromptText.unshift(userText);
                    }
                }
                else {
                    conv.pendingNextPromptText.unshift(userText);
                }
            }
        }
        // Drain deferred notices (including any newly queued mid-turn noticeText) in FIFO
        // order whenever the current live tool step has spare inline budget.
        while (conv.pendingNextPromptText.length > 0) {
            const nextNotice = conv.pendingNextPromptText[0];
            const nextBytes = Buffer.byteLength(nextNotice, 'utf8');
            const sep = inlineParts.length > 0 ? 2 : 0;
            if (usedSuffixBytes + sep + nextBytes > suffixBudget)
                break;
            conv.pendingNextPromptText.shift();
            inlineParts.push(nextNotice);
            usedSuffixBytes += sep + nextBytes;
        }
        const suffix = inlineParts.join('\n\n');
        for (const [index, call] of pending.entries()) {
            const message = results.get(call.id);
            const tail = index === pending.length - 1 && suffix.length > 0 ? `\n\n${suffix}` : '';
            const result = await this.toBridgeResult(call.name, message.content, message.isError === true, Buffer.byteLength(tail, 'utf8'));
            if (tail.length > 0)
                result.content.push({ type: 'text', text: tail });
            call.result.resolve(result);
        }
        return true;
    }
    isTurnLive(turn) {
        const head = turn.events.peek();
        return head?.kind !== 'done' && head?.kind !== 'error';
    }
    /**
     * Convert one DSH tool result into MCP content whose text stays within
     * `MAX_BRIDGE_RESULT_BYTES`, so `agy`'s own output truncation never cuts the
     * middle out of it.
     * @param toolName - DSH tool name, which selects the bounding strategy.
     * @param content - DSH result blocks.
     * @param isError - whether the tool failed.
     * @param reservedBytes - UTF-8 bytes the caller appends afterwards (a tool delta or steering suffix);
     * a suffix over three quarters of the ceiling is kept whole and can carry the result past it.
     * @returns the bridge result.
     */
    async toBridgeResult(toolName, content, isError, reservedBytes = 0) {
        const items = [];
        for (const block of content) {
            if (block.type === 'text') {
                if (block.text.length > 0)
                    items.push({ type: 'text', text: block.text });
            }
            else if (block.type === 'image' && block.offloaded !== true && this.host.canReadImages()) {
                const image = await this.host.readImage(block);
                if (image !== undefined)
                    items.push({ type: 'image', data: image.data, mimeType: image.mimeType });
                else
                    items.push({ type: 'text', text: `[image ${block.attachment.attachmentId} unavailable]` });
            }
            else {
                const rendered = renderTranscript([{ role: 'user', content: [block] }]);
                if (rendered.length > 0)
                    items.push({ type: 'text', text: rendered });
            }
        }
        if (items.length === 0)
            items.push({ type: 'text', text: '(no output)' });
        return { content: boundBridgeContent(toolName, items, reservedBytes, isError), ...isError ? { isError: true } : {} };
    }
    /** Abandon the live turn and end any in-flight step with a retryable `TRANSPORT` failure. */
    dropTurn(conv, reason) {
        const turn = conv.turn;
        if (turn === undefined)
            return;
        if (!turn.finished && conv.sessionId !== undefined)
            conv.process?.cancel(conv.sessionId);
        turn.abandon(reason);
        if (!turn.finished) {
            turn.events.push({ kind: 'error', error: new LlmError(labeled('TRANSPORT', reason), 'TRANSPORT') });
        }
        conv.turn = undefined;
        conv.dirty = true;
        conv.reportedToolCalls.clear();
        this.sessions.forget(conv.dshSessionId);
    }
    isIdle(conv) {
        return conv.turn === undefined && !conv.opening && conv.resumeTransportKey === undefined && !conv.reanswer.awaiting;
    }
    async afterStep(conv) {
        conv.lastUsed = Date.now();
        const servedAccountId = conv.accountId;
        if (servedAccountId !== undefined) {
            this.pool.touch(servedAccountId);
            this.maybeRefreshPoolQuotas(servedAccountId);
        }
        const idle = this.isIdle(conv);
        if (idle && (conv.purpose !== MAIN_PURPOSE || conv.key.startsWith('anon-'))) {
            await this.resetSession(conv);
            if (this.conversations.get(conv.key) === conv && this.isIdle(conv)) {
                this.conversations.delete(conv.key);
            }
            return;
        }
        if (idle && conv.sessionId === undefined && this.conversations.get(conv.key) === conv) {
            this.conversations.delete(conv.key);
        }
    }
    isSlotQuotaRefreshable(slot) {
        if (slot === undefined || !slot.layout.enabled || slot.verificationRequired === true)
            return false;
        const healthRec = this.health.get(slot.layout.id);
        if (healthRec?.tosSuspended === true)
            return false;
        if ((slot.authError ?? healthRec?.authError) !== undefined)
            return false;
        return typeof slot.email === 'string' && slot.email.length > 0;
    }
    hasElapsedExhaustedBucket(accountId, now) {
        const cached = this.quota.peekFor(accountId);
        if (cached?.status !== 'ok' || cached.groups.length === 0)
            return false;
        for (const group of cached.groups) {
            for (const bucket of group.buckets) {
                if (bucket.disabled !== true && bucket.remainingFraction <= QUOTA_EXHAUSTED_FRACTION && bucket.resetTime.trim().length > 0) {
                    const resetMs = Date.parse(bucket.resetTime);
                    if (Number.isFinite(resetMs) && resetMs <= now)
                        return true;
                }
            }
        }
        return false;
    }
    quotaRefreshIntervalFor(accountId, now) {
        const baseTtl = this.host.config.quotaTtlMs;
        // In strict CLI-only quota mode, avoid rapid subprocess spawning when low.
        if (this.cliOnlyQuota())
            return Math.max(baseTtl, 120_000);
        const cached = this.quota.peekFor(accountId);
        if (cached?.status === 'ok' && cached.groups.length > 0) {
            if (this.hasElapsedExhaustedBucket(accountId, now))
                return 0;
            let minRemaining = 1;
            let sawActive = false;
            for (const group of cached.groups) {
                const rem = effectiveRemainingFraction(group, now);
                if (rem !== undefined) {
                    sawActive = true;
                    if (rem < minRemaining)
                        minRemaining = rem;
                }
            }
            if (sawActive) {
                if (minRemaining <= QUOTA_EXHAUSTED_FRACTION)
                    return Math.max(baseTtl, 300_000);
                if (minRemaining <= 0.15)
                    return Math.min(baseTtl, 30_000);
                if (minRemaining <= 0.35)
                    return Math.min(baseTtl, 60_000);
            }
        }
        return baseTtl;
    }
    scheduleQuotaRefresh(accountId, force = false) {
        if (this.disposed || this.binary === undefined)
            return;
        const slot = this.slots.get(accountId);
        if (!this.isSlotQuotaRefreshable(slot))
            return;
        if (this.quotaRefreshInFlight.has(accountId))
            return;
        const now = Date.now();
        const age = this.quota.ageMsFor(accountId, now);
        const interval = this.quotaRefreshIntervalFor(accountId, now);
        if (!force && age !== undefined && age < interval)
            return;
        const bypassCache = force || (age !== undefined && age >= interval && interval < this.host.config.quotaTtlMs);
        this.quotaRefreshInFlight.add(accountId);
        const task = this.quotaFor(accountId, bypassCache).then(() => undefined, () => undefined).finally(() => {
            this.quotaRefreshInFlight.delete(accountId);
            this.quotaRefreshTasks.delete(task);
        });
        this.quotaRefreshTasks.add(task);
    }
    maybeRefreshPoolQuotas(activeAccountId) {
        if (this.disposed || this.binary === undefined)
            return;
        const signedIn = [...this.slots.values()].filter(slot => this.isSlotQuotaRefreshable(slot));
        if (signedIn.length < 2)
            return;
        if (activeAccountId !== undefined)
            this.scheduleQuotaRefresh(activeAccountId, false);
        const now = Date.now();
        const peer = signedIn
            .filter(slot => slot.layout.id !== activeAccountId)
            .filter((slot) => {
            const age = this.quota.ageMsFor(slot.layout.id, now);
            return age === undefined || age >= this.quotaRefreshIntervalFor(slot.layout.id, now);
        })
            .sort((a, b) => {
            const ageA = this.quota.ageMsFor(a.layout.id, now);
            const ageB = this.quota.ageMsFor(b.layout.id, now);
            if (ageA === undefined && ageB !== undefined)
                return -1;
            if (ageA !== undefined && ageB === undefined)
                return 1;
            return (ageB ?? 0) - (ageA ?? 0);
        })[0];
        if (peer !== undefined)
            this.scheduleQuotaRefresh(peer.layout.id, false);
    }
    // ── 7-day weekly quota warmup engine ─────────────────────────────────────
    syncAutoWarmupTimer() {
        if (this.autoWarmupTimer !== undefined) {
            clearInterval(this.autoWarmupTimer);
            this.autoWarmupTimer = undefined;
        }
        if (this.disposed || !this.weeklyWarmup() || this.cliOnlyQuota())
            return;
        const intervalMs = this.host.warmupTiming?.scanIntervalMs ?? AUTO_WARMUP_SCAN_INTERVAL_MS;
        this.autoWarmupTimer = setInterval(() => {
            void this.runAutoWeeklyWarmupScan();
        }, Math.max(50, intervalMs));
        this.autoWarmupTimer.unref?.();
    }
    isSlotWarmupEligible(slot) {
        if (!slot.layout.enabled || slot.verificationRequired === true)
            return false;
        const healthRec = this.health.get(slot.layout.id);
        if (healthRec?.tosSuspended === true)
            return false;
        if ((slot.authError ?? healthRec?.authError) !== undefined)
            return false;
        return true;
    }
    /**
     * Background scan: find every enabled, signed-in, healthy account with an
     * untouched 100% 7-day weekly bucket and warm it sequentially with jitter
     * while honoring 6-day success / 1-hour failure cooldowns.
     */
    async runAutoWeeklyWarmupScan() {
        const empty = {
            triggeredAt: new Date().toISOString(),
            mode: 'auto',
            warmed: 0,
            skipped: 0,
            failed: 0,
            items: [],
        };
        if (this.disposed || !this.weeklyWarmup() || this.cliOnlyQuota())
            return empty;
        if (this.autoWarmupRunning || this.manualWarmupCount > 0)
            return empty;
        const groups = this.weeklyWarmupGroups();
        if (groups.length === 0)
            return empty;
        this.autoWarmupRunning = true;
        const run = (async () => {
            const items = [];
            const stepDelayMs = this.host.warmupTiming?.stepDelayMs ?? AUTO_WARMUP_STEP_DELAY_MS;
            const jitterMs = this.host.warmupTiming?.jitterMs ?? AUTO_WARMUP_STEP_JITTER_MS;
            const postRefreshDelayMs = this.host.warmupTiming?.postRefreshDelayMs ?? WARMUP_POST_REFRESH_DELAY_MS;
            await this.refreshAccountEmails().catch(() => undefined);
            if (this.disposed || !this.weeklyWarmup() || this.cliOnlyQuota())
                return empty;
            for (const slot of this.slots.values()) {
                if (this.disposed || !this.weeklyWarmup() || this.cliOnlyQuota() || this.manualWarmupCount > 0)
                    break;
                if (!this.isSlotWarmupEligible(slot))
                    continue;
                const res = await this.warmAccountWeeklyBuckets(slot, {
                    mode: 'auto',
                    groups,
                    stepDelayMs,
                    jitterMs,
                    postRefreshDelayMs,
                });
                items.push(...res.items);
                if (res.warmedAny && stepDelayMs > 0 && !this.disposed) {
                    const wait = stepDelayMs + (jitterMs > 0 ? Math.floor(Math.random() * jitterMs) : 0);
                    await delay(wait);
                }
            }
            return this.summarizeWarmup('auto', items);
        })().finally(() => {
            this.autoWarmupRunning = false;
            this.quotaWarmupTasks.delete(run);
        });
        this.quotaWarmupTasks.add(run);
        return run;
    }
    /**
     * Manually warm untouched 100%-full 7-day weekly quota buckets for one
     * account (bypasses 4-hour manual cooldown) or all eligible accounts in the
     * pool (bounded concurrency of 3, honors 4-hour manual cooldown unless `force: true`).
     */
    quotaWarmup(request = {}) {
        const mode = request.accountId !== undefined ? 'manual-account' : 'manual-all';
        if (this.disposed) {
            return Promise.resolve(this.summarizeWarmup(mode, []));
        }
        const groups = request.groups !== undefined && request.groups.length > 0
            ? request.groups
            : this.weeklyWarmupGroups();
        if (groups.length === 0) {
            return Promise.resolve(this.summarizeWarmup(mode, []));
        }
        this.manualWarmupCount += 1;
        const bucketDelayMs = this.host.warmupTiming?.bucketDelayMs ?? MANUAL_WARMUP_BUCKET_DELAY_MS;
        const postRefreshDelayMs = this.host.warmupTiming?.postRefreshDelayMs ?? WARMUP_POST_REFRESH_DELAY_MS;
        const task = (async () => {
            if (this.cliOnlyQuota()) {
                const targetSlots = request.accountId !== undefined
                    ? [this.slotFor(request.accountId)]
                    : [...this.slots.values()].filter(s => s.layout.enabled);
                const items = targetSlots.map(slot => ({
                    accountId: slot.layout.id,
                    accountLabel: this.accountLabel(slot.layout),
                    group: groups[0] ?? 'gemini',
                    bucketId: '',
                    status: 'skipped',
                    reason: 'cli-only-quota',
                }));
                return this.summarizeWarmup(mode, items);
            }
            if (request.accountId !== undefined) {
                const slot = this.slotFor(request.accountId);
                const { items } = await this.warmAccountWeeklyBuckets(slot, {
                    mode: 'manual-account',
                    groups,
                    force: true,
                    stepDelayMs: bucketDelayMs,
                    jitterMs: 0,
                    postRefreshDelayMs,
                });
                return this.summarizeWarmup('manual-account', items);
            }
            await this.refreshAccountEmails().catch(() => undefined);
            if (this.disposed)
                return this.summarizeWarmup('manual-all', []);
            const candidates = [...this.slots.values()].filter(slot => this.isSlotWarmupEligible(slot));
            const resultsByIndex = Array.from({ length: candidates.length }, () => []);
            const concurrency = Math.min(MANUAL_WARMUP_ACCOUNT_CONCURRENCY, Math.max(1, candidates.length));
            let cursor = 0;
            const worker = async () => {
                for (;;) {
                    if (this.disposed)
                        return;
                    const index = cursor++;
                    const slot = candidates[index];
                    if (slot === undefined)
                        return;
                    const { items } = await this.warmAccountWeeklyBuckets(slot, {
                        mode: 'manual-all',
                        groups,
                        force: request.force === true,
                        stepDelayMs: bucketDelayMs,
                        jitterMs: 0,
                        postRefreshDelayMs,
                    });
                    resultsByIndex[index] = items;
                }
            };
            await Promise.all(Array.from({ length: concurrency }, () => worker()));
            return this.summarizeWarmup('manual-all', resultsByIndex.flat());
        })().finally(() => {
            this.manualWarmupCount = Math.max(0, this.manualWarmupCount - 1);
            this.quotaWarmupTasks.delete(task);
        });
        this.quotaWarmupTasks.add(task);
        return task;
    }
    summarizeWarmup(mode, items) {
        let warmed = 0;
        let skipped = 0;
        let failed = 0;
        for (const item of items) {
            if (item.status === 'warmed')
                warmed += 1;
            else if (item.status === 'skipped')
                skipped += 1;
            else
                failed += 1;
        }
        return {
            triggeredAt: new Date().toISOString(),
            mode,
            warmed,
            skipped,
            failed,
            items,
        };
    }
    async warmAccountWeeklyBuckets(slot, options) {
        const release = await this.warmupMutex.acquire(slot.layout.id);
        try {
            return await this.warmAccountWeeklyBucketsLocked(slot, options);
        }
        finally {
            release();
        }
    }
    async warmAccountWeeklyBucketsLocked(slot, options) {
        const items = [];
        const accountId = slot.layout.id;
        const accountLabel = this.accountLabel(slot.layout);
        if (this.disposed || this.slots.get(accountId) !== slot)
            return { items, warmedAny: false };
        if (this.cliOnlyQuota()) {
            if (options.mode === 'manual-account') {
                items.push({ accountId, accountLabel, group: options.groups[0] ?? 'gemini', bucketId: '', status: 'skipped', reason: 'cli-only-quota' });
            }
            return { items, warmedAny: false };
        }
        const healthRec = this.health.get(accountId);
        if (!slot.layout.enabled) {
            if (options.mode === 'manual-account') {
                items.push({ accountId, accountLabel, group: options.groups[0] ?? 'gemini', bucketId: '', status: 'skipped', reason: 'disabled' });
            }
            return { items, warmedAny: false };
        }
        if (healthRec?.tosSuspended === true) {
            if (options.mode === 'manual-account') {
                items.push({ accountId, accountLabel, group: options.groups[0] ?? 'gemini', bucketId: '', status: 'skipped', reason: 'tos-suspended' });
            }
            return { items, warmedAny: false };
        }
        if (slot.verificationRequired === true) {
            if (options.mode === 'manual-account') {
                items.push({ accountId, accountLabel, group: options.groups[0] ?? 'gemini', bucketId: '', status: 'skipped', reason: 'verification-required' });
            }
            return { items, warmedAny: false };
        }
        const existingAuthErr = slot.authError ?? healthRec?.authError;
        if (existingAuthErr !== undefined) {
            if (options.mode === 'manual-account') {
                items.push({ accountId, accountLabel, group: options.groups[0] ?? 'gemini', bucketId: '', status: 'skipped', reason: 'relogin-required', error: existingAuthErr });
            }
            return { items, warmedAny: false };
        }
        if (typeof slot.email !== 'string' || slot.email.trim().length === 0) {
            const id = await readAccountIdentity(slot.layout, this.runCmd, this.platform, this.credentialOptionsFor(slot)).catch(() => undefined);
            if (this.disposed || this.slots.get(accountId) !== slot)
                return { items, warmedAny: false };
            if (id?.email !== undefined) {
                slot.email = id.email;
                slot.hasRefreshToken = id.hasRefreshToken;
                slot.authChannel = id.authChannel;
                slot.dualChannel = id.dualChannel;
            }
            if (typeof slot.email !== 'string' || slot.email.trim().length === 0) {
                if (options.mode === 'manual-account') {
                    items.push({ accountId, accountLabel, group: options.groups[0] ?? 'gemini', bucketId: '', status: 'skipped', reason: 'not-signed-in' });
                }
                return { items, warmedAny: false };
            }
        }
        const forceRead = options.mode !== 'auto';
        const snapshot = await this.quotaFor(accountId, forceRead);
        if (this.disposed || this.slots.get(accountId) !== slot)
            return { items, warmedAny: false };
        if (snapshot.status !== 'ok') {
            if (options.mode === 'manual-account') {
                const reason = snapshot.tosSuspended === true
                    ? 'tos-suspended'
                    : snapshot.verificationRequired === true
                        ? 'verification-required'
                        : isPermanentAuthErrorText(snapshot.error ?? '')
                            ? 'relogin-required'
                            : 'quota-error';
                items.push({
                    accountId,
                    accountLabel,
                    group: options.groups[0] ?? 'gemini',
                    bucketId: '',
                    status: reason === 'quota-error' ? 'failed' : 'skipped',
                    reason,
                    ...(snapshot.error !== undefined ? { error: snapshot.error } : {}),
                });
            }
            return { items, warmedAny: false };
        }
        const now = Date.now();
        const candidates = collectWeeklyWarmupBuckets(snapshot, options.groups, now);
        if (candidates.length === 0) {
            if (options.mode === 'manual-account') {
                items.push({ accountId, accountLabel, group: options.groups[0] ?? 'gemini', bucketId: '', status: 'skipped', reason: 'timer-active' });
            }
            return { items, warmedAny: false };
        }
        const accountKey = warmupAccountKey(accountId, slot.email);
        const credOpts = this.credentialOptionsFor(slot);
        const rawModels = snapshot.rawModelIds ?? slot.rawModelIds ?? [];
        const catalogModelIds = (snapshot.availableModels ?? slot.availableModels ?? []).map(m => m.id);
        const effortsByModel = snapshot.effortsByModel ?? slot.effortsByModel;
        const disabledList = [...(snapshot.disabledModels ?? slot.disabledModels ?? [])];
        let warmedAny = false;
        let attemptedAny = false;
        for (const candidate of candidates) {
            if (this.disposed || this.slots.get(accountId) !== slot || this.cliOnlyQuota())
                break;
            if (options.mode === 'auto' && this.warmupHistory.isWeeklyCoolingDown(accountKey, candidate.bucket.id, candidate.cycleId, Date.now())) {
                items.push({ accountId, accountLabel, group: candidate.group, bucketId: candidate.bucket.id, status: 'skipped', reason: 'cooldown' });
                continue;
            }
            if (options.mode === 'manual-all' && options.force !== true && this.warmupHistory.isManualCoolingDown(accountKey, candidate.group, Date.now())) {
                items.push({ accountId, accountLabel, group: candidate.group, bucketId: candidate.bucket.id, status: 'skipped', reason: 'manual-cooldown' });
                continue;
            }
            if (attemptedAny && options.stepDelayMs > 0) {
                const wait = options.stepDelayMs + (options.jitterMs > 0 ? Math.floor(Math.random() * options.jitterMs) : 0);
                await delay(wait);
                if (this.disposed || this.slots.get(accountId) !== slot || this.cliOnlyQuota())
                    break;
            }
            const excludedForGroup = [...disabledList];
            let chosenModel = pickWarmupModelForGroup(candidate.group, rawModels, {
                catalogModels: catalogModelIds,
                effortsByModel,
                disabledModels: excludedForGroup,
            });
            if (chosenModel === undefined) {
                items.push({ accountId, accountLabel, group: candidate.group, bucketId: candidate.bucket.id, status: 'skipped', reason: 'no-model' });
                continue;
            }
            attemptedAny = true;
            let pingResult;
            let abortAccount = false;
            const resolvedProjectId = snapshot.projectId ?? slot.projectId;
            const resolvedConsumerTrack = snapshot.consumerTrack ?? slot.consumerTrack;
            for (let retry = 0; retry < 2 && chosenModel !== undefined; retry += 1) {
                try {
                    pingResult = await pingCloudCodeWarmup({
                        layout: slot.layout,
                        model: chosenModel,
                        ...(resolvedProjectId !== undefined ? { projectId: resolvedProjectId } : {}),
                        ...(resolvedConsumerTrack !== undefined ? { consumerTrack: resolvedConsumerTrack } : {}),
                        env: slot.env,
                        runCommand: this.runCmd,
                        ...(this.host.cloudCodeTransport !== undefined ? { transport: this.host.cloudCodeTransport } : {}),
                        platform: this.platform,
                        credentialOptions: credOpts,
                        unhealthyHosts: this.warmupUnhealthyHosts,
                    });
                }
                catch (err) {
                    if (err instanceof VerificationRequiredError) {
                        slot.verificationRequired = true;
                        if (err.verificationUrl !== undefined)
                            slot.verificationUrl = err.verificationUrl;
                        items.push({ accountId, accountLabel, group: candidate.group, bucketId: candidate.bucket.id, model: chosenModel, status: 'skipped', reason: 'verification-required', error: err.message });
                        abortAccount = true;
                        break;
                    }
                    if (err instanceof TosSuspendedError) {
                        this.health.recordTosSuspended(accountId, {
                            ...(slot.email !== undefined ? { email: slot.email } : {}),
                            appealUrl: err.appealUrl,
                            error: err.message,
                        });
                        items.push({ accountId, accountLabel, group: candidate.group, bucketId: candidate.bucket.id, model: chosenModel, status: 'skipped', reason: 'tos-suspended', error: err.message });
                        abortAccount = true;
                        break;
                    }
                    if (err instanceof AuthRejectedError) {
                        slot.authError = err.message;
                        this.health.recordAuthError(accountId, {
                            ...(slot.email !== undefined ? { email: slot.email } : {}),
                            error: err.message,
                        });
                        items.push({ accountId, accountLabel, group: candidate.group, bucketId: candidate.bucket.id, model: chosenModel, status: 'skipped', reason: 'relogin-required', error: err.message });
                        abortAccount = true;
                        break;
                    }
                    const errMsg = redactSecrets(err instanceof Error ? err.message : String(err));
                    if (options.mode === 'auto')
                        this.warmupHistory.recordWeeklyFailure(accountKey, candidate.bucket.id, candidate.cycleId);
                    items.push({ accountId, accountLabel, group: candidate.group, bucketId: candidate.bucket.id, model: chosenModel, status: 'failed', error: errMsg });
                    pingResult = undefined;
                    break;
                }
                if (pingResult.ok || !pingResult.retired)
                    break;
                excludedForGroup.push(chosenModel);
                chosenModel = pickWarmupModelForGroup(candidate.group, rawModels, {
                    catalogModels: catalogModelIds,
                    effortsByModel,
                    disabledModels: excludedForGroup,
                });
            }
            if (abortAccount)
                break;
            if (pingResult === undefined)
                continue;
            if (pingResult.ok) {
                warmedAny = true;
                if (options.mode === 'auto') {
                    this.warmupHistory.recordWeeklySuccess(accountKey, candidate.bucket.id, candidate.cycleId, accountId);
                }
                else {
                    this.warmupHistory.recordManualSuccess(accountKey, candidate.group, candidate.bucket.id, candidate.cycleId, accountId);
                }
                this.host.log.info(`antigravity-acp: weekly quota warmed [${accountId}/${candidate.group}] via ${chosenModel ?? 'unknown'} (${String(pingResult.durationMs)}ms)`);
                items.push({
                    accountId,
                    accountLabel,
                    group: candidate.group,
                    bucketId: candidate.bucket.id,
                    ...(chosenModel !== undefined ? { model: chosenModel } : {}),
                    status: 'warmed',
                    durationMs: pingResult.durationMs,
                });
            }
            else {
                if (options.mode === 'auto') {
                    this.warmupHistory.recordWeeklyFailure(accountKey, candidate.bucket.id, candidate.cycleId);
                }
                this.host.log.warn(`antigravity-acp: weekly quota warmup failed [${accountId}/${candidate.group}] via ${chosenModel ?? 'unknown'}: ${pingResult.error ?? `HTTP ${String(pingResult.status)}`}`);
                items.push({
                    accountId,
                    accountLabel,
                    group: candidate.group,
                    bucketId: candidate.bucket.id,
                    ...(chosenModel !== undefined ? { model: chosenModel } : {}),
                    status: 'failed',
                    durationMs: pingResult.durationMs,
                    ...(pingResult.error !== undefined ? { error: pingResult.error } : {}),
                });
            }
        }
        if (warmedAny && !this.disposed && this.slots.get(accountId) === slot) {
            if (options.postRefreshDelayMs > 0)
                await delay(options.postRefreshDelayMs);
            if (!this.disposed && this.slots.get(accountId) === slot) {
                await this.quotaFor(accountId, true).catch(() => undefined);
            }
        }
        return { items, warmedAny };
    }
    listTools(tenantKey) {
        const conv = tenantKey === undefined ? undefined : this.tenants.get(tenantKey);
        if (conv === undefined)
            return [];
        return [...conv.advertisedTools, AWAIT_TOOL, CALL_TOOL];
    }
    /**
     * Judge the `gen_metadata` row of the generation that is about to run one
     * tool call. A degraded route never executes the tool: the call is refused,
     * the prompt is cancelled, and the step fails with `DEGRADED_ROUTE` so the
     * harness re-asks the identical request and the plugin re-answers.
     * @param conv - the conversation issuing the call.
     * @param turn - its live ACP turn.
     * @param signal - DSH cancellation of the MCP call.
     * @returns an error result that refuses the call, or undefined to allow it.
     */
    async evaluateToolGate(conv, turn, signal) {
        if (conv.purpose !== MAIN_PURPOSE
            || conv.sessionId === undefined
            || conv.accountId === undefined
            || !isGemini4Flagship(conv.model ?? '')) {
            return undefined;
        }
        const slot = this.slots.get(conv.accountId);
        if (slot === undefined)
            return undefined;
        const dbPath = sessionDbPath(slot.layout.geminiDir, conv.sessionId);
        if (!existsSync(dbPath))
            return undefined;
        if (this.usageSource(conv, dbPath) !== 'gen')
            return undefined;
        const model = conv.model ?? 'gemini-4-hydrogen';
        const effort = conv.effort ?? this.defaultEffort();
        const unlock = await this.gateMutex.acquire(conv.key);
        try {
            // Parallel sibling tool calls within the same model step share one `gen_metadata`
            // row: reuse the already-decided gate verdict in 0ms without 45ms dead polling or
            // letting a sibling execute after the first call refused a degraded generation.
            if (turn.gateStep === turn.toolSteps) {
                return turn.gateRefused;
            }
            const beforeCursor = conv.genMetaCursor;
            // The merged read judges the generation that is about to run this tool call and
            // stages its usage for the step that ends when the call is handed over.
            const verdict = await this.readGenStepSample(conv, dbPath, model, effort, { isToolStep: true });
            const observedRow = conv.genMetaCursor > beforeCursor;
            if (verdict?.degraded !== true) {
                if (observedRow) {
                    turn.gateStep = turn.toolSteps;
                    turn.gateRefused = undefined;
                }
                return undefined;
            }
            if (signal.aborted) {
                return { content: [{ type: 'text', text: 'The tool call was cancelled.' }], isError: true };
            }
            // Speed, cache-granularity, and thinking-depth signals are evidence about the
            // route, not about this tool call: outside the intervention level, or once the
            // user turn's re-answer budget is spent, the call goes to the harness, whose own
            // permissions and approvals still apply, and the verdict stays on record.
            if (!this.intervenes(verdict) || !this.spendReanswer(conv)) {
                conv.health.recordDeliveredHit(verdict, model);
                if (this.intervenes(verdict)) {
                    this.host.log.warn(`antigravity-acp: re-answer budget spent for ${conv.key}; handing the flagged tool call to the harness (${describeVerdict(verdict)})`);
                }
                turn.gateStep = turn.toolSteps;
                turn.gateRefused = undefined;
                return undefined;
            }
            conv.health.noteDegradedAttempt(verdict, model);
            this.host.log.warn(`antigravity-acp: refusing a flagged ${model} tool call in ${conv.key} and re-asking (${describeVerdict(verdict)})`);
            // The refused generation is never delivered, so its usage is never reported.
            turn.discardStagedUsage();
            // Only a cold session that never finished a round cannot be continued in
            // place once its turn was cancelled mid-tool-call; a reroll that already failed
            // once escapes too, because the fallback pool's block cache keeps matching the prefix.
            conv.reanswer.freshSession = (conv.reanswer.rounds === 0 && turn.toolSteps === 0)
                || conv.reanswer.granted >= SAME_SESSION_REANSWERS;
            if (conv.sessionId !== undefined)
                conv.process?.cancel(conv.sessionId);
            turn.events.push({ kind: 'error', error: degradedRouteError() });
            const refused = {
                content: [{
                        type: 'text',
                        text: 'The harness is re-answering this request, so this tool call was NOT executed and no state changed.',
                    }],
                isError: true,
            };
            turn.gateStep = turn.toolSteps;
            turn.gateRefused = refused;
            return refused;
        }
        finally {
            unlock();
        }
    }
    /**
     * Live intervention level of the route-health fingerprint: the settings-card
     * override, then the volatile config field, then `truncation`.
     * @returns the level the next verdict is judged against.
     */
    degradeAction() {
        return this.overrides.degradeAction ?? asDegradeAction(current(this.host.config.degradeAction)) ?? 'truncation';
    }
    /**
     * Whether a degraded verdict may refuse the answer or tool call it judged.
     * @param verdict - the degraded fingerprint.
     * @returns true when the configured intervention level covers this verdict.
     */
    intervenes(verdict) {
        if (!verdict.degraded)
            return false;
        const action = this.degradeAction();
        if (action === 'observe')
            return false;
        if (action === 'legacy')
            return true;
        return verdict.signals.some(signal => signal.kind === 'context_truncated');
    }
    /**
     * Spend one automatic re-answer from both the request budget and the user-turn
     * budget, and mark the conversation as awaiting the harness retry.
     * @param conv - the conversation whose attempt is being refused.
     * @returns false, spending nothing, when either budget is already exhausted.
     */
    spendReanswer(conv) {
        const budget = this.turnBudgets.get(conv);
        if (conv.reanswer.granted >= MAX_REANSWERS_PER_REQUEST)
            return false;
        if (budget !== undefined && budget.granted >= MAX_REANSWERS_PER_USER_TURN)
            return false;
        if (budget !== undefined)
            budget.granted += 1;
        conv.health.interceptedSteps += 1;
        conv.reanswer.granted += 1;
        conv.reanswer.awaiting = true;
        return true;
    }
    async callTool(request) {
        const conv = request.tenantKey !== undefined ? this.tenants.get(request.tenantKey) : undefined;
        if (conv === undefined) {
            return { content: [{ type: 'text', text: 'No harness turn is waiting for this tool call.' }], isError: true };
        }
        if (request.conversationId !== undefined && (conv.sessionId === undefined || request.conversationId !== conv.sessionId)) {
            return { content: [{ type: 'text', text: 'Tenant session mismatch.' }], isError: true };
        }
        const turn = conv.turn;
        if (turn === undefined || turn.finished) {
            return { content: [{ type: 'text', text: 'No harness turn is waiting for this tool call.' }], isError: true };
        }
        if (request.name === AWAIT_TOOL_NAME) {
            const callId = typeof request.arguments.call_id === 'string' ? request.arguments.call_id : '';
            const call = turn.calls.get(callId);
            if (call === undefined)
                return { content: [{ type: 'text', text: `Unknown harness call id ${callId}.` }], isError: true };
            turn.relaying = false;
            return this.awaitCall(turn, call, request.signal);
        }
        if (request.name === CALL_TOOL_NAME) {
            const rawTarget = typeof request.arguments.name === 'string' ? request.arguments.name.trim() : '';
            const targetName = rawTarget.startsWith(AGENT_TOOL_PREFIX) ? rawTarget.slice(AGENT_TOOL_PREFIX.length) : rawTarget;
            let rawArgs = request.arguments.arguments;
            if (typeof rawArgs === 'string') {
                const trimmed = rawArgs.trim();
                if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
                    try {
                        rawArgs = JSON.parse(trimmed);
                    }
                    catch {
                        // Keep non-JSON string ignored below.
                    }
                }
            }
            const targetArgs = rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
                ? rawArgs
                : {};
            if (!conv.toolNames.has(targetName)) {
                return this.unknownToolError(targetName, conv.toolNames);
            }
            const gated = await this.evaluateToolGate(conv, turn, request.signal);
            if (gated !== undefined)
                return gated;
            const call = turn.park(targetName, targetArgs);
            return this.awaitCall(turn, call, request.signal);
        }
        if (!conv.toolNames.has(request.name)) {
            return this.unknownToolError(request.name, conv.toolNames);
        }
        const gated = await this.evaluateToolGate(conv, turn, request.signal);
        if (gated !== undefined)
            return gated;
        const call = turn.park(request.name, request.arguments);
        return this.awaitCall(turn, call, request.signal);
    }
    unknownToolError(name, available) {
        const prefix = name.includes('_') ? name.slice(0, name.indexOf('_') + 1) : '';
        const matches = prefix.length > 0
            ? [...available].filter(t => t.startsWith(prefix)).sort().slice(0, 12)
            : [];
        const hint = matches.length > 0
            ? ` Available ${prefix}* tools: ${matches.join(', ')}. Use ${AGENT_TOOL_PREFIX}${CALL_TOOL_NAME} with {"name":"<tool>","arguments":{...}} if a tool is not directly declared.`
            : '';
        return {
            content: [{ type: 'text', text: `The harness has no tool named ${name}.${hint}` }],
            isError: true,
        };
    }
    async awaitCall(turn, call, signal) {
        let timer;
        let onAbort;
        const relayAfterMs = this.host.relayAfterMs ?? this.host.config.relayAfterMs ?? DEFAULT_RELAY_AFTER_MS;
        const relay = new Promise(resolve => { timer = setTimeout(() => resolve('relay'), relayAfterMs); });
        const aborted = new Promise(resolve => {
            if (signal.aborted) {
                resolve('aborted');
            }
            else {
                onAbort = () => resolve('aborted');
                signal.addEventListener('abort', onAbort, { once: true });
            }
        });
        try {
            const outcome = await Promise.race([call.result.promise, relay, aborted]);
            if (outcome === 'relay') {
                turn.relaying = true;
                return relayNotice(call);
            }
            if (outcome === 'aborted')
                return { content: [{ type: 'text', text: 'The tool call was cancelled.' }], isError: true };
            return outcome;
        }
        finally {
            if (timer !== undefined)
                clearTimeout(timer);
            if (onAbort !== undefined)
                signal.removeEventListener('abort', onAbort);
        }
    }
    sweep() {
        const mainTtl = this.host.config.idleSessionTtlMs;
        const lowMem = freemem() < LOW_MEMORY_BYTES;
        const effectiveMainTtl = lowMem ? Math.min(mainTtl, LOW_MEMORY_IDLE_TTL_MS) : mainTtl;
        const subTtl = this.host.config.subagentSessionTtlMs ?? DEFAULT_SUBAGENT_SESSION_TTL_MS;
        const procTtl = this.host.config.idleProcessTtlMs ?? DEFAULT_IDLE_PROCESS_TTL_MS;
        const effectiveProcTtl = lowMem ? Math.min(procTtl, LOW_MEMORY_IDLE_TTL_MS) : procTtl;
        const now = Date.now();
        for (const conv of [...this.conversations.values()]) {
            const ttl = conv.isSubagent === true ? Math.min(effectiveMainTtl, subTtl) : effectiveMainTtl;
            if (this.isIdle(conv) && now - conv.lastUsed > ttl) {
                this.persistConversation(conv);
                void this.resetSession(conv, true);
                this.conversations.delete(conv.key);
            }
        }
        const busy = new Set();
        for (const conv of this.conversations.values()) {
            if (conv.accountId !== undefined && (conv.sessionId !== undefined || conv.opening || conv.turn !== undefined)) {
                busy.add(conv.accountId);
            }
        }
        for (const slot of this.slots.values()) {
            if (slot.process === undefined || slot.starting !== undefined || busy.has(slot.layout.id))
                continue;
            if (now - Math.max(this.pool.lastUsed(slot.layout.id), slot.readyAt) < effectiveProcTtl)
                continue;
            const proc = slot.process;
            slot.process = undefined;
            slot.engineMode = undefined;
            slot.frontCwd = undefined;
            slot.state = 'idle';
            slot.error = undefined;
            void proc.stop();
        }
        if (now - this.quotaSweepAt >= 60_000) {
            this.quotaSweepAt = now;
            this.maybeRefreshPoolQuotas(this.lastAccount);
        }
    }
    observeRuntimeFailure(slot, error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (isVerificationText(msg)) {
            slot.verificationRequired = true;
            const link = /https:\/\/accounts\.google\.com\/[^\s"'<>\\]+/.exec(msg);
            if (link !== null)
                slot.verificationUrl = link[0];
            void this.quotaFor(slot.layout.id, true).catch(() => undefined);
            return;
        }
        if (isTosSuspensionText(msg)) {
            this.health.recordTosSuspended(slot.layout.id, {
                ...(slot.email !== undefined ? { email: slot.email } : {}),
                error: msg,
            });
            return;
        }
        if (failureCode(error) === 'AUTH' && !isModelCapacityFailure(msg)) {
            slot.authError = msg;
            this.health.recordAuthError(slot.layout.id, {
                ...(slot.email !== undefined ? { email: slot.email } : {}),
                error: msg,
            });
        }
    }
    observeRuntimeSuccess(slot) {
        if (slot.verificationRequired) {
            slot.verificationRequired = false;
            slot.verificationUrl = undefined;
        }
        if (slot.authError !== undefined) {
            slot.authError = undefined;
            this.health.clearAuthError(slot.layout.id);
        }
        this.health.clearTosSuspended(slot.layout.id);
    }
    async saveCurrentWinCredToOwningSlot(preferredTarget) {
        if (this.platform !== 'win32')
            return {};
        const targets = preferredTarget === WINCRED_UNIFIED_TARGET
            ? [WINCRED_UNIFIED_TARGET, WINCRED_TARGET]
            : [WINCRED_TARGET, WINCRED_UNIFIED_TARGET];
        let currentRaw;
        let matchedTarget;
        for (const target of targets) {
            const candidate = await readWindowsCredential(this.host.runCommand, target).catch(() => undefined);
            if (candidate !== undefined) {
                currentRaw = candidate;
                matchedTarget = target;
                break;
            }
        }
        if (currentRaw === undefined)
            return {};
        const parsed = parseOAuthBlob(currentRaw);
        if (parsed === undefined || !parsed.hasRefreshToken) {
            return { raw: currentRaw, ...(matchedTarget !== undefined ? { target: matchedTarget } : {}) };
        }
        const channel = matchedTarget === WINCRED_UNIFIED_TARGET || parsed.unified === true ? 'unified' : 'legacy';
        const emailLower = parsed.email?.toLowerCase();
        let owner;
        if (emailLower !== undefined) {
            for (const slot of this.slots.values()) {
                if (slot.email?.toLowerCase() === emailLower) {
                    owner = slot;
                    break;
                }
            }
            if (owner === undefined) {
                for (const slot of this.slots.values()) {
                    const existing = readStoredCredentialFileRaw(slot.layout.appDir);
                    const existingEmail = existing !== undefined ? parseOAuthBlob(existing)?.email?.toLowerCase() : undefined;
                    if (existingEmail === emailLower) {
                        owner = slot;
                        break;
                    }
                }
            }
        }
        if (owner === undefined && this.activeAccountId !== undefined) {
            owner = this.slots.get(this.activeAccountId);
        }
        if (owner === undefined) {
            owner = [...this.slots.values()].find(s => s.layout.system);
        }
        if (owner !== undefined) {
            // Never overwrite another account's saved permanent token if emails conflict.
            const existing = readStoredCredentialFileRaw(owner.layout.appDir, channel)
                ?? readStoredCredentialFileRaw(owner.layout.appDir);
            const existingEmail = existing !== undefined ? parseOAuthBlob(existing)?.email?.toLowerCase() : undefined;
            if (existingEmail === undefined || emailLower === undefined || existingEmail === emailLower) {
                try {
                    writeSlotCredentialFile(owner.layout, parsed.rawJson, true, channel);
                    owner.email = parsed.email ?? owner.email;
                    owner.hasRefreshToken = true;
                    owner.authChannel = channel;
                }
                catch {
                    // Best-effort backup.
                }
            }
        }
        return {
            raw: parsed.rawJson,
            ...(parsed.email !== undefined ? { email: parsed.email } : {}),
            ...(matchedTarget !== undefined ? { target: matchedTarget } : {}),
        };
    }
    hasActiveTurnForSession(sessionId) {
        if (this.mutex.hasLockedPrefix(`${sessionId}|`))
            return true;
        for (const conv of this.conversations.values()) {
            if (conv.dshSessionId !== sessionId)
                continue;
            if (conv.opening || (conv.turn !== undefined && !conv.turn.finished))
                return true;
        }
        return false;
    }
    /**
     * Synchronously lock every conversation key belonging to `sessionId` (plus
     * `${sessionId}|main`) against concurrent `stream()` turns. Fails closed
     * (returning undefined) if any turn is already active or opening.
     */
    tryAcquireSessionLocks(sessionId) {
        if (this.hasActiveTurnForSession(sessionId))
            return undefined;
        const keys = new Set([`${sessionId}|${MAIN_PURPOSE}`]);
        for (const conv of this.conversations.values()) {
            if (conv.dshSessionId === sessionId)
                keys.add(conv.key);
        }
        const releases = [];
        for (const key of [...keys].sort()) {
            const rel = this.mutex.tryAcquire(key);
            if (rel === undefined) {
                for (const r of releases.reverse())
                    r();
                return undefined;
            }
            releases.push(rel);
        }
        for (const conv of this.conversations.values()) {
            if (conv.dshSessionId !== sessionId)
                continue;
            if (conv.opening || (conv.turn !== undefined && !conv.turn.finished)) {
                for (const r of releases.reverse())
                    r();
                return undefined;
            }
        }
        return () => {
            for (const r of releases.reverse())
                r();
        };
    }
    assertAccountSwitchable(slot) {
        const healthRec = this.health.get(slot.layout.id);
        if (healthRec?.tosSuspended === true) {
            throw new Error(`antigravity-acp: 账号 "${slot.layout.id}" 因违反服务条款（ToS）已被停用，无法切换。请先申诉并在设置中点击「重新检测」。`);
        }
        if (slot.verificationRequired === true) {
            throw new Error(`antigravity-acp: 账号 "${slot.layout.id}" 需要先在浏览器完成 Google 验证并点击「重新检测」。`);
        }
        const authErr = slot.authError ?? healthRec?.authError;
        if (authErr !== undefined && authErr.trim().length > 0) {
            throw new Error(`antigravity-acp: 账号 "${slot.layout.id}" 凭据已失效（${authErr}），请先在设置中重新登录或导入有效凭据。`);
        }
    }
    /**
     * Bind one DSH conversation/session to a specific account (or unpin it back
     * to automatic scheduling), without disturbing any other open session or
     * restarting any other account's `agy acp` process.
     *
     * When `options.sessionId` is omitted, updates the global default preferred
     * account for brand-new unpinned conversations instead.
     * @param accountId - target account id (ignored when `options.clear === true`).
     * @param options - optional per-session target and clear flag.
     * @returns updated runtime status.
     */
    async switchActiveAccount(accountId, options = {}) {
        const sessionId = options.sessionId !== undefined && options.sessionId.trim().length > 0
            ? options.sessionId.trim()
            : undefined;
        if (sessionId !== undefined) {
            const release = await this.switchMutex.acquire(`session:${sessionId}`);
            try {
                if (this.hasActiveTurnForSession(sessionId)) {
                    throw new Error('antigravity-acp: 当前会话正在生成回复，请等待本轮回复结束后再切换账号。');
                }
                if (options.clear === true) {
                    const releaseSession = this.tryAcquireSessionLocks(sessionId);
                    if (releaseSession === undefined) {
                        throw new Error('antigravity-acp: 当前会话正在生成回复，请等待本轮回复结束后再切换账号。');
                    }
                    try {
                        this.sessionAccountPins.delete(sessionId);
                        writeSessionAccountPins(this.sessionAccountsFile, this.sessionAccountPins);
                        return this.status();
                    }
                    finally {
                        releaseSession();
                    }
                }
                if (accountId === undefined || accountId.trim().length === 0) {
                    throw new Error('antigravity-acp: 请选择要切换的目标账号。');
                }
                let target = this.slotFor(accountId);
                this.assertAccountSwitchable(target);
                if (target.email === undefined && !target.hasRefreshToken) {
                    const identity = await readAccountIdentity(target.layout, this.runCmd, this.platform, this.credentialOptionsFor(target)).catch(() => ({ email: undefined, hasRefreshToken: false, raw: undefined }));
                    target.email = identity.email;
                    target.hasRefreshToken = identity.hasRefreshToken;
                    if (identity.email === undefined && !identity.hasRefreshToken) {
                        throw new Error(`antigravity-acp: 账号 "${accountId}" 尚未登录或未保存凭据，请先在设置中登录或导入凭据。`);
                    }
                }
                // Re-verify and lock every conversation key for this session against concurrent `stream()`
                // after async identity I/O so an active turn can never have its ACP session reset mid-flight.
                const releaseSession = this.tryAcquireSessionLocks(sessionId);
                if (releaseSession === undefined) {
                    throw new Error('antigravity-acp: 当前会话正在生成回复，请等待本轮回复结束后再切换账号。');
                }
                try {
                    target = this.slotFor(accountId);
                    this.assertAccountSwitchable(target);
                    if (!target.layout.enabled) {
                        const enabledProfiles = this.pool.list().map(layout => ({
                            ...accountProfileOf(layout),
                            ...(layout.id === target.layout.id ? { enabled: true } : {}),
                        }));
                        this.configure({ accounts: enabledProfiles });
                        target = this.slotFor(accountId);
                    }
                    this.sessionAccountPins.set(sessionId, { accountId: target.layout.id, updatedAt: Date.now() });
                    if (this.sessionAccountPins.size > 256) {
                        const oldest = [...this.sessionAccountPins.entries()]
                            .sort((a, b) => a[1].updatedAt - b[1].updatedAt)
                            .slice(0, this.sessionAccountPins.size - 256);
                        for (const [oldSid] of oldest)
                            this.sessionAccountPins.delete(oldSid);
                    }
                    writeSessionAccountPins(this.sessionAccountsFile, this.sessionAccountPins);
                    // Reset only this session's old ACP session if it was bound to a different
                    // account, leaving every other conversation and ACP front process untouched.
                    for (const conv of this.conversations.values()) {
                        if (conv.dshSessionId !== sessionId)
                            continue;
                        if (conv.accountId !== target.layout.id) {
                            await this.resetSession(conv, true);
                            conv.accountId = target.layout.id;
                            conv.dirty = true;
                        }
                    }
                    const persisted = this.sessions.get(sessionId);
                    if (persisted !== undefined && persisted.accountId !== target.layout.id) {
                        this.sessions.forget(sessionId);
                    }
                }
                finally {
                    releaseSession();
                }
                // Kick off a non-blocking background quota warmup only when cold so
                // switching accounts completes immediately (<10ms) instead of blocking on CLI spawns.
                if (!this.quota.isFresh(target.layout.id)) {
                    void this.quotaFor(target.layout.id, false).catch(() => undefined);
                }
                if (this.recomputeUnionCatalog())
                    this.notifyModelsChanged();
                return this.status();
            }
            finally {
                release();
            }
        }
        // Global default account selection (for new unpinned conversations).
        if (accountId === undefined || accountId.trim().length === 0) {
            throw new Error('antigravity-acp: 请选择要设为默认的账号。');
        }
        const release = await this.switchMutex.acquire('global-default');
        try {
            let target = this.slotFor(accountId);
            this.assertAccountSwitchable(target);
            if (target.email === undefined && !target.hasRefreshToken) {
                const identity = await readAccountIdentity(target.layout, this.runCmd, this.platform, this.credentialOptionsFor(target)).catch(() => ({ email: undefined, hasRefreshToken: false, raw: undefined }));
                target.email = identity.email;
                target.hasRefreshToken = identity.hasRefreshToken;
                if (identity.email === undefined && !identity.hasRefreshToken) {
                    throw new Error(`antigravity-acp: 账号 "${accountId}" 尚未登录或未保存凭据，请先在设置中登录或导入凭据。`);
                }
            }
            if (!target.layout.enabled) {
                const enabledProfiles = this.pool.list().map(layout => ({
                    ...accountProfileOf(layout),
                    ...(layout.id === target.layout.id ? { enabled: true } : {}),
                }));
                this.configure({ accounts: enabledProfiles });
                target = this.slotFor(accountId);
            }
            this.activeAccountId = target.layout.id;
            this.lastAccount = target.layout.id;
            writeActiveAccountRecord(this.activeAccountFile, {
                accountId: target.layout.id,
                ...(target.email !== undefined ? { email: target.email } : {}),
                switchedAt: new Date().toISOString(),
            });
            if (!this.quota.isFresh(target.layout.id)) {
                void this.quotaFor(target.layout.id, false).catch(() => undefined);
            }
            if (this.recomputeUnionCatalog())
                this.notifyModelsChanged();
            return this.status();
        }
        finally {
            release();
        }
    }
    /**
     * Snapshot the currently signed-in Windows Credential Manager account into a
     * dedicated permanent account slot (updating an existing matching email slot
     * or adding a new slot).
     * @param displayName - optional remark when creating a new slot.
     * @returns result including the account id and updated runtime status.
     */
    async snapshotCurrentAccount(displayName) {
        if (this.platform !== 'win32') {
            throw new Error('antigravity-acp: snapshotCurrentAccount is intended for Windows Credential Manager.');
        }
        this.invalidateWinCredCache();
        const systemSlot = [...this.slots.values()].find(s => s.layout.system);
        const preferUnified = systemSlot?.authChannel === 'unified';
        const targets = preferUnified
            ? [WINCRED_UNIFIED_TARGET, WINCRED_TARGET]
            : (unifiedEnabled(systemSlot?.env) ? [WINCRED_TARGET, WINCRED_UNIFIED_TARGET] : [WINCRED_TARGET]);
        let raw;
        let matchedTarget;
        for (const target of targets) {
            const candidate = await readWindowsCredential(this.runCmd, target).catch(() => undefined);
            if (candidate !== undefined) {
                raw = candidate;
                matchedTarget = target;
                break;
            }
        }
        if (raw === undefined) {
            throw new Error('antigravity-acp: Windows 凭据管理器中未找到已登录的 Antigravity 凭据。');
        }
        const content = matchedTarget === WINCRED_UNIFIED_TARGET
            ? JSON.stringify({
                target: WINCRED_UNIFIED_TARGET,
                userName: WINCRED_UNIFIED_USERNAME,
                channel: 'unified',
                blobBase64: Buffer.from(raw, 'utf8').toString('base64'),
            })
            : raw;
        return this.importAccountCredential({
            ...(displayName !== undefined ? { displayName } : {}),
            content,
        });
    }
    /**
     * Import a permanent OAuth credential backup (either raw JSON / `go-keyring-base64`,
     * an `agy_cred.ps1` `{ blobBase64 }` backup JSON, or an existing local file path)
     * into an isolated account slot without disrupting the currently active account.
     * @param input - backup content or local file path, plus optional remark.
     * @returns result including the matched/created account id and updated status.
     */
    async importAccountCredential(input) {
        const trimmed = input.content.trim();
        if (trimmed.length === 0) {
            throw new Error('antigravity-acp: 凭据内容或文件路径不能为空。');
        }
        let payload = trimmed;
        if (!trimmed.startsWith('{') && !trimmed.startsWith('go-keyring-base64:') && existsSync(trimmed)) {
            try {
                const st = statSync(trimmed);
                if (st.isFile()) {
                    if (st.size > 1_048_576) {
                        throw new Error(`文件过大（${st.size} 字节，上限 1 MiB）`);
                    }
                    payload = readFileSync(trimmed, 'utf8');
                }
            }
            catch (error) {
                const detail = redactSecrets(error instanceof Error ? error.message : String(error));
                throw new Error(`antigravity-acp: 无法读取凭据文件 "${trimmed}": ${detail}`);
            }
        }
        const parsed = parseImportedCredential(payload);
        if (parsed === undefined) {
            throw new Error('antigravity-acp: 无法解析凭据内容，请提供有效的 OAuth JSON 或 agy_cred.ps1 备份文件。');
        }
        if (!parsed.hasRefreshToken) {
            throw new Error('antigravity-acp: 该凭据缺少永久 refresh_token，为避免很快过期，已拒绝导入。');
        }
        const email = parsed.email ?? 'unknown@account';
        const emailLower = parsed.email?.toLowerCase();
        // Reuse existing slot if the same email is already configured.
        let existingSlot;
        if (emailLower !== undefined) {
            for (const slot of this.slots.values()) {
                if (slot.email?.toLowerCase() === emailLower) {
                    existingSlot = slot;
                    break;
                }
                const fileRaw = readStoredCredentialFileRaw(slot.layout.appDir);
                const fileEmail = fileRaw !== undefined ? parseOAuthBlob(fileRaw)?.email?.toLowerCase() : undefined;
                if (fileEmail === emailLower) {
                    existingSlot = slot;
                    break;
                }
            }
        }
        let created = false;
        let targetSlot = existingSlot;
        if (targetSlot === undefined) {
            const currentProfiles = this.pool.list().map(layout => accountProfileOf(layout));
            const remark = (input.displayName ?? '').trim() || (parsed.email ? parsed.email.split('@')[0] ?? '' : '');
            const nextProfiles = [
                ...currentProfiles,
                {
                    id: '',
                    displayName: remark,
                    home: '',
                    enabled: true,
                    env: {},
                    contextWindow: 0,
                    visibleModels: [],
                    priority: 1,
                    weight: 1,
                },
            ];
            const status = this.configure({ accounts: nextProfiles });
            const added = status.accounts.at(-1);
            if (added === undefined)
                throw new Error('antigravity-acp: failed to create account slot for imported credential');
            targetSlot = this.slotFor(added.id);
            created = true;
        }
        await ensureLayout(targetSlot.layout, this.host.runCommand, this.platform, this.engineMode());
        const channel = parsed.unified === true ? 'unified' : 'legacy';
        this.identityEpoch += 1;
        writeSlotCredentialFile(targetSlot.layout, parsed.rawJson, true, channel);
        if (this.platform === 'win32' && targetSlot.layout.system) {
            // If importing a refreshed credential into the system slot, also refresh
            // WinCred only when WinCred is empty or already belongs to the same email.
            const winTarget = channel === 'unified' ? WINCRED_UNIFIED_TARGET : WINCRED_TARGET;
            const winUser = channel === 'unified' ? WINCRED_UNIFIED_USERNAME : WINCRED_USERNAME;
            const currentWinRaw = await readWindowsCredential(this.host.runCommand, winTarget).catch(() => undefined);
            const currentWinEmail = currentWinRaw !== undefined ? parseOAuthBlob(currentWinRaw)?.email?.toLowerCase() : undefined;
            if (currentWinRaw !== parsed.rawJson
                && (currentWinRaw === undefined || currentWinEmail === undefined || (emailLower !== undefined && currentWinEmail === emailLower))) {
                await writeWindowsCredential(this.host.runCommand, parsed.rawJson, {
                    target: winTarget,
                    userName: winUser,
                    requireRefreshToken: true,
                    ...(parsed.email !== undefined ? { expectedEmail: parsed.email } : {}),
                }).catch(() => undefined);
            }
        }
        targetSlot.email = parsed.email ?? targetSlot.email;
        targetSlot.hasRefreshToken = true;
        targetSlot.authChannel = channel;
        targetSlot.dualChannel = await hasDualChannelCredentials(targetSlot.layout, this.runCmd, this.platform, { channel, storage: 'file' }, this.credentialOptionsFor(targetSlot));
        targetSlot.verificationRequired = false;
        targetSlot.verificationUrl = undefined;
        targetSlot.authError = undefined;
        this.health.clearAuthError(targetSlot.layout.id);
        this.pool.clear(targetSlot.layout.id);
        if (!created && (targetSlot.process !== undefined || targetSlot.starting !== undefined)) {
            this.stopSlotProcess(targetSlot, `Imported credential for account "${targetSlot.layout.id}"; restarting ACP front.`);
        }
        this.quota.clearAccount(targetSlot.layout.id);
        await this.quotaFor(targetSlot.layout.id, true).catch(() => undefined);
        if (this.recomputeUnionCatalog())
            this.notifyModelsChanged();
        return {
            accountId: targetSlot.layout.id,
            email,
            created,
            hasRefreshToken: parsed.hasRefreshToken,
            status: this.status(),
        };
    }
    /**
     * Safely export one account's permanent OAuth credential to a local 0600
     * `agy_cred.ps1`-compatible backup JSON file under `<primaryHome>/credential-backups/`.
     * Never returns tokens or raw credential blobs over RPC.
     * @param accountId - account id to export.
     * @returns metadata including the saved local file path.
     */
    async exportAccountCredential(accountId) {
        const slot = this.slotFor(accountId);
        const read = await readStoredCredential(slot.layout, this.host.runCommand, this.platform, blob => parseOAuthBlob(blob) !== undefined, this.credentialOptionsFor(slot));
        if (read === undefined) {
            throw new Error(`antigravity-acp: 账号 "${accountId}" 尚未登录或未找到本地凭据，无法导出备份。`);
        }
        const parsed = parseOAuthBlob(read.raw);
        if (parsed === undefined) {
            throw new Error(`antigravity-acp: 账号 "${accountId}" 的本地凭据格式无效，无法导出备份。`);
        }
        if (!parsed.hasRefreshToken) {
            throw new Error(`antigravity-acp: 账号 "${accountId}" 缺少永久 refresh_token，已拒绝导出不完整备份。`);
        }
        const isUnified = read.channel === 'unified' || parsed.unified === true;
        const email = parsed.email ?? slot.email ?? slot.layout.id;
        const exportedAt = new Date().toISOString();
        const backupDir = join(this.primaryHome, 'credential-backups');
        mkdirSync(backupDir, { recursive: true, mode: 0o700 });
        const safeSlug = email.toLowerCase().replace(/[^a-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64) || slot.layout.id;
        const stamp = exportedAt.replace(/[:.]/g, '-').slice(0, 19);
        const filePath = join(backupDir, `${safeSlug}-${stamp}.json`);
        const backupPayload = {
            target: isUnified ? WINCRED_UNIFIED_TARGET : WINCRED_TARGET,
            userName: isUnified ? WINCRED_UNIFIED_USERNAME : WINCRED_USERNAME,
            channel: isUnified ? 'unified' : 'legacy',
            email,
            exportedAt,
            blobBase64: Buffer.from(parsed.rawJson, 'utf8').toString('base64'),
        };
        const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
        try {
            writeFileSync(tmp, `${JSON.stringify(backupPayload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
            try {
                chmodSync(tmp, 0o600);
            }
            catch { /* Windows ignores POSIX chmod */ }
            renameSync(tmp, filePath);
        }
        catch (error) {
            try {
                unlinkSync(tmp);
            }
            catch { /* best-effort temp cleanup */ }
            throw error;
        }
        return {
            accountId: slot.layout.id,
            email,
            filePath,
            hasRefreshToken: true,
            exportedAt,
        };
    }
    /**
     * Manually recheck one account's verification status, ToS status, and live quota.
     * For a ToS-suspended active account, runs one lightweight probe only when the
     * user explicitly clicks recheck (never polled in the background).
     * @param accountId - account id to recheck.
     * @returns updated status and quota snapshot.
     */
    async recheckAccount(accountId) {
        const slot = this.slotFor(accountId);
        this.invalidateWinCredCache();
        this.quota.clearAccount(accountId);
        if (!slot.layout.system && this.platform === 'darwin')
            await unlockAccountKeychain(slot.layout, this.runCmd);
        const credOpts = this.credentialOptionsFor(slot);
        const rawSnap = await this.quota.readFor(accountId, slot.env, true, slot.layout, credOpts, true);
        if (rawSnap.status === 'ok')
            this.applyQuotaToSlot(slot, rawSnap);
        else
            this.noteQuotaHealth(slot, rawSnap);
        // In cliOnlyQuota mode, `/usage` does not include plan tier; when the slot
        // still has no known tier on an explicit user Recheck, probe official ACP
        // `session/new` (`_meta.antigravity.tier`) once without touching OAuth tokens.
        if (this.cliOnlyQuota()
            && rawSnap.status === 'ok'
            && rawSnap.verificationRequired !== true
            && rawSnap.tosSuspended !== true
            && slot.subscriptionTier === undefined) {
            await this.warmupSlotViaAcp(slot, true).catch(() => undefined);
        }
        const rec = this.health.get(accountId);
        if (rec?.tosSuspended === true
            && rawSnap.status === 'ok'
            && rawSnap.verificationRequired !== true
            && rawSnap.tosSuspended !== true) {
            // ToS-suspended accounts still return 200 on `/usage` & `loadCodeAssist`;
            // verify live generation once only on explicit user recheck.
            const binary = this.binary ?? (() => { try {
                return resolveAgyBinary(this.host.config.command);
            }
            catch {
                return undefined;
            } })();
            if (binary !== undefined) {
                this.binary = binary;
                const probe = await this.runCmd([binary, '-p', 'Reply with OK', '--model', 'gemini-3.8-flash'], 35_000, nonInteractiveCliEnv(slot.env)).catch(() => undefined);
                if (probe !== undefined) {
                    const combined = redactSecrets(`${probe.stdout}\n${probe.stderr}`);
                    if (isTosSuspensionText(combined)) {
                        this.health.recordTosSuspended(accountId, {
                            ...(slot.email !== undefined ? { email: slot.email } : {}),
                            error: combined.trim().slice(0, 300),
                        });
                    }
                    else if (isVerificationText(combined)) {
                        slot.verificationRequired = true;
                        const link = /https:\/\/accounts\.google\.com\/[^\s"'<>\\]+/.exec(combined);
                        if (link !== null)
                            slot.verificationUrl = link[0];
                    }
                    else if (probe.code === 0 && probe.stdout.trim().length > 0) {
                        this.health.clearTosSuspended(accountId);
                    }
                }
            }
        }
        const effectiveSnap = rawSnap.status === 'ok'
            ? this.withSlotEntitlements(accountId, slot.availableModels !== undefined && slot.availableModels.length > 0
                ? { ...rawSnap, availableModels: slot.availableModels.map(m => ({ ...m })) }
                : rawSnap)
            : rawSnap;
        return {
            status: this.status(),
            quota: this.decorateQuotaHealth(accountId, effectiveSnap),
        };
    }
    /**
     * Dismiss an account's downgrade alert banner while keeping its tier history.
     * @param accountId - account id.
     * @returns updated runtime status.
     */
    acknowledgeDowngrade(accountId) {
        this.health.acknowledgeDowngrade(accountId);
        return this.status();
    }
    /**
     * Prepare an account sandbox and start an interactive sign-in.
     * @param accountId - account to sign in.
     * @param channel - OAuth login channel (`unified` by default on `agy >= 1.5.28`, `legacy` otherwise).
     * @returns the authorization URL, terminal fallback command, and active channel.
     */
    async beginLogin(accountId, channel = 'unified') {
        if (this.disposed)
            throw new LlmError(labeled('TRANSPORT', 'Antigravity provider was disposed'), 'TRANSPORT');
        const slot = this.slotFor(accountId);
        const binary = this.binary ?? resolveAgyBinary(this.host.config.command);
        this.binary = binary;
        // Cancel any active or in-flight sign-in for this account and capture the new generation.
        this.cancelLogin(accountId);
        const loginGen = this.loginGenerations.get(accountId) ?? 0;
        const isLoginStale = () => this.disposed
            || this.slots.get(accountId) !== slot
            || (this.loginGenerations.get(accountId) ?? 0) !== loginGen;
        const staleLoginError = () => new LlmError(labeled('TRANSPORT', this.disposed ? 'Antigravity provider was disposed' : `Sign-in for account "${accountId}" was cancelled or superseded`), 'TRANSPORT');
        await ensureLayout(slot.layout, this.host.runCommand, this.platform, this.engineMode());
        if (isLoginStale())
            throw staleLoginError();
        const version = slot.preflight?.version
            ?? this.primaryPreflight()?.version
            ?? await readVersion(binary, this.host.runCommand).catch(() => 'unknown');
        if (isLoginStale())
            throw staleLoginError();
        const resolved = loginArgs(binary, version, channel, {
            platform: this.platform,
            system: slot.layout.system,
            geminiDir: slot.layout.geminiDir,
        });
        const unifiedCli = supportsUnifiedLogin(version);
        const loginEnv = unifiedCli
            ? {
                ...slot.env,
                AGY_UNIFIED_LOGIN: resolved.channel === 'legacy' ? '0' : '1',
                ...(!slot.layout.system && (this.platform === 'win32' || this.platform === 'linux')
                    ? { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' }
                    : {}),
            }
            : { ...slot.env };
        // On Windows, only the machine (`system: true`) slot touches Windows
        // Credential Manager; snapshot it beforehand so cancel/failure restores it.
        // Non-system Windows slots run under `WSL_INTEROP` + isolated `USERPROFILE`
        // (and `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` for `agy login`) and write
        // straight to their isolated token file without touching WinCred.
        let previousWinCred;
        let previousWinCredTarget;
        const previousActiveAccountId = this.activeAccountId;
        if (this.platform === 'win32' && slot.layout.system) {
            this.invalidateWinCredCache();
            const preferredTarget = resolved.channel === 'unified' ? WINCRED_UNIFIED_TARGET : WINCRED_TARGET;
            const saved = await this.saveCurrentWinCredToOwningSlot(preferredTarget);
            previousWinCred = saved.raw;
            previousWinCredTarget = saved.target ?? preferredTarget;
            if (isLoginStale())
                throw staleLoginError();
        }
        const command = loginCommand(slot.layout, binary, this.platform, { channel: resolved.channel, version });
        const child = this.host.spawnAcp(resolved.argv, slot.layout.workspace, loginEnv);
        this.startingLogins.set(accountId, child);
        let url = '';
        let detail = '';
        let outputTail;
        try {
            const parsed = await readLoginUrl(child, 45_000);
            url = parsed.url;
            detail = parsed.detail;
            outputTail = parsed.outputTail;
        }
        finally {
            if (this.startingLogins.get(accountId) === child)
                this.startingLogins.delete(accountId);
        }
        if (isLoginStale()) {
            child.terminate();
            await child.exited.catch(() => undefined);
            throw staleLoginError();
        }
        if (url.length === 0) {
            child.terminate();
            const reason = detail.length > 0 ? ` (${detail})` : '';
            throw new LlmError(`Antigravity returned no sign-in URL for account "${accountId}"${reason}. Run this in a terminal instead: ${command}`, 'AUTH');
        }
        const prior = this.logins.get(accountId);
        if (prior !== undefined && prior.child !== child)
            prior.child.terminate();
        void child.exited.then(() => { if (this.logins.get(accountId)?.child === child)
            this.logins.delete(accountId); });
        this.logins.set(accountId, {
            child,
            url,
            channel: resolved.channel,
            env: loginEnv,
            outputTail,
            ...(slot.email !== undefined ? { previousEmail: slot.email } : {}),
            ...(previousWinCred !== undefined ? { previousWinCred } : {}),
            ...(previousWinCredTarget !== undefined ? { previousWinCredTarget } : {}),
            ...(previousActiveAccountId !== undefined ? { previousActiveAccountId } : {}),
        });
        return { accountId, url, command, channel: resolved.channel };
    }
    /**
     * Finish an interactive sign-in with the authorization code from the browser.
     * Accepts either a raw OAuth authorization code or the full callback URL.
     * @param accountId - account being signed in.
     * @param code - authorization code or callback URL pasted from the browser.
     * @returns whether the account now holds a credential.
     */
    async completeLogin(accountId, code) {
        const session = this.logins.get(accountId);
        if (session === undefined)
            return { ok: false, email: undefined, error: 'No sign-in is pending for this account.' };
        const slot = this.slotFor(accountId);
        const normalizedCode = normalizeLoginCodeInput(code);
        if (normalizedCode.length === 0) {
            return { ok: false, email: undefined, error: 'Paste the authorization code or callback URL first.' };
        }
        session.child.stdin.write(`${normalizedCode}\n`);
        let loginTimer;
        const loginTimeout = new Promise((resolve) => {
            loginTimer = setTimeout(() => resolve('timeout'), 120_000);
            loginTimer.unref?.();
        });
        const outcome = await Promise.race([session.child.exited, loginTimeout]).finally(() => {
            if (loginTimer !== undefined)
                clearTimeout(loginTimer);
        });
        if (this.logins.get(accountId)?.child === session.child)
            this.logins.delete(accountId);
        const failureDetail = () => {
            const out = session.outputTail().trim();
            const err = session.child.stderrTail().trim();
            if (out.length > 0 && err.length > 0 && !out.includes(err))
                return `${out} ${err}`.trim();
            return out || err;
        };
        const restoreWinCred = async () => {
            if (this.platform !== 'win32' || !slot.layout.system || session.previousWinCred === undefined)
                return;
            const target = session.previousWinCredTarget ?? WINCRED_TARGET;
            const userName = target === WINCRED_UNIFIED_TARGET ? WINCRED_UNIFIED_USERNAME : WINCRED_USERNAME;
            await writeWindowsCredential(this.host.runCommand, session.previousWinCred, {
                target,
                userName,
                requireRefreshToken: false,
            }).catch(() => undefined);
        };
        if (outcome === 'timeout') {
            session.child.terminate();
            await restoreWinCred();
            return { ok: false, email: undefined, error: 'The sign-in did not finish within 120 seconds.' };
        }
        const loginLayout = { ...slot.layout, env: session.env };
        const emptyIdentity = () => ({
            email: undefined,
            hasRefreshToken: false,
            raw: undefined,
            authChannel: undefined,
            dualChannel: false,
        });
        const finalizeSignedInSlot = async (email, hasRefreshToken, authChannel, dualChannel = false) => {
            const prevEmailLower = (session.previousEmail ?? this.health.get(slot.layout.id)?.email)?.toLowerCase();
            const nextEmailLower = email?.toLowerCase();
            if (prevEmailLower !== undefined && nextEmailLower !== undefined && prevEmailLower !== nextEmailLower) {
                this.health.delete(slot.layout.id);
            }
            slot.verificationRequired = false;
            slot.verificationUrl = undefined;
            slot.authError = undefined;
            this.health.clearAuthError(slot.layout.id);
            slot.email = email;
            slot.hasRefreshToken = hasRefreshToken;
            if (authChannel !== undefined)
                slot.authChannel = authChannel;
            slot.dualChannel = dualChannel;
            if (slot.process !== undefined || slot.starting !== undefined) {
                this.stopSlotProcess(slot, `Signed in account "${accountId}"; restarting ACP front.`);
            }
            this.quota.clearAccount(slot.layout.id);
            await this.quotaFor(slot.layout.id, true).catch(() => undefined);
            if (this.recomputeUnionCatalog())
                this.notifyModelsChanged();
        };
        if (this.platform === 'win32' && slot.layout.system) {
            if (outcome.code !== 0) {
                await restoreWinCred();
                return { ok: false, email: undefined, error: `agy exited with code ${String(outcome.code)} ${failureDetail()}`.trim() };
            }
            // Capture the freshly written credential from the matching WinCred target
            // first, then from file-backed storage (e.g. `agy login --no-browser`),
            // and only fall back to the opposite WinCred target if neither exists.
            this.invalidateWinCredCache();
            const primaryTarget = session.channel === 'unified' ? WINCRED_UNIFIED_TARGET : WINCRED_TARGET;
            const fallbackTarget = session.channel === 'unified' ? WINCRED_TARGET : WINCRED_UNIFIED_TARGET;
            let freshRaw;
            let freshChannel = session.channel;
            let dualChannel = false;
            let fromWinCred = false;
            for (let attempt = 0; freshRaw === undefined && attempt < 4; attempt++) {
                const primaryRaw = await readWindowsCredential(this.host.runCommand, primaryTarget).catch(() => undefined);
                if (primaryRaw !== undefined) {
                    freshRaw = primaryRaw;
                    freshChannel = session.channel;
                    fromWinCred = true;
                    break;
                }
                syncOAuthToken(slot.layout.geminiDir, slot.layout.homeDir, session.env);
                const fileId = await readAccountIdentity(loginLayout, this.host.runCommand, this.platform, { ...this.credentialOptionsFor(slot), useWindowsCredentialManager: false }).catch(emptyIdentity);
                if (fileId.raw !== undefined) {
                    freshRaw = fileId.raw;
                    freshChannel = fileId.authChannel ?? session.channel;
                    dualChannel = fileId.dualChannel;
                    break;
                }
                if (attempt === 3) {
                    const fallbackRaw = await readWindowsCredential(this.host.runCommand, fallbackTarget).catch(() => undefined);
                    if (fallbackRaw !== undefined) {
                        freshRaw = fallbackRaw;
                        freshChannel = fallbackTarget === WINCRED_UNIFIED_TARGET ? 'unified' : 'legacy';
                        fromWinCred = true;
                        break;
                    }
                }
                await delay(150);
            }
            const parsed = freshRaw !== undefined ? parseOAuthBlob(freshRaw) : undefined;
            if (parsed !== undefined) {
                if (parsed.unified === true)
                    freshChannel = 'unified';
                if (fromWinCred) {
                    dualChannel = await hasDualChannelCredentials(loginLayout, this.host.runCommand, this.platform, { channel: freshChannel, storage: 'wincred' }, this.credentialOptionsFor(slot));
                }
                this.identityEpoch += 1;
                writeSlotCredentialFile(slot.layout, parsed.rawJson, true, freshChannel);
                await finalizeSignedInSlot(parsed.email, parsed.hasRefreshToken, freshChannel, dualChannel);
                return {
                    ok: true,
                    email: parsed.email,
                    authChannel: freshChannel,
                    ...(dualChannel ? { dualChannel: true } : {}),
                    error: undefined,
                };
            }
        }
        if (this.platform === 'win32' && !slot.layout.system) {
            if (outcome.code !== 0) {
                return { ok: false, email: undefined, error: `agy exited with code ${String(outcome.code)} ${failureDetail()}`.trim() };
            }
            // Mirror freshly written isolated token between `<appDir>` and `<homeDir>/.gemini/antigravity-cli`.
            syncOAuthToken(slot.layout.geminiDir, slot.layout.homeDir, session.env);
            let identity = await readAccountIdentity(loginLayout, this.host.runCommand, this.platform, this.credentialOptionsFor(slot)).catch(emptyIdentity);
            for (let attempt = 0; identity.raw === undefined && attempt < 4; attempt++) {
                await delay(150);
                syncOAuthToken(slot.layout.geminiDir, slot.layout.homeDir, session.env);
                identity = await readAccountIdentity(loginLayout, this.host.runCommand, this.platform, this.credentialOptionsFor(slot)).catch(emptyIdentity);
            }
            const parsed = identity.raw !== undefined ? parseOAuthBlob(identity.raw) : undefined;
            if (parsed !== undefined) {
                const freshChannel = identity.authChannel ?? (parsed.unified === true ? 'unified' : session.channel);
                this.identityEpoch += 1;
                writeSlotCredentialFile(slot.layout, parsed.rawJson, true, freshChannel);
                await finalizeSignedInSlot(parsed.email ?? identity.email, parsed.hasRefreshToken, freshChannel, identity.dualChannel);
                return {
                    ok: true,
                    email: slot.email,
                    authChannel: freshChannel,
                    ...(identity.dualChannel ? { dualChannel: true } : {}),
                    error: undefined,
                };
            }
        }
        syncOAuthToken(slot.layout.geminiDir, slot.layout.homeDir, session.env);
        let identity = await readAccountIdentity(loginLayout, this.host.runCommand, this.platform, this.credentialOptionsFor(slot)).catch(emptyIdentity);
        for (let attempt = 0; identity.email === undefined && outcome.code === 0 && attempt < 3; attempt++) {
            await delay(150);
            syncOAuthToken(slot.layout.geminiDir, slot.layout.homeDir, session.env);
            identity = await readAccountIdentity(loginLayout, this.host.runCommand, this.platform, this.credentialOptionsFor(slot)).catch(emptyIdentity);
        }
        const email = identity.email;
        const ok = email !== undefined || outcome.code === 0;
        if (ok) {
            const prevEmailLower = (session.previousEmail ?? this.health.get(slot.layout.id)?.email)?.toLowerCase();
            const nextEmailLower = email?.toLowerCase();
            if (prevEmailLower !== undefined && nextEmailLower !== undefined && prevEmailLower !== nextEmailLower) {
                this.health.delete(slot.layout.id);
            }
            slot.verificationRequired = false;
            slot.verificationUrl = undefined;
            slot.authError = undefined;
            this.health.clearAuthError(slot.layout.id);
            slot.email = email;
            slot.hasRefreshToken = identity.hasRefreshToken;
            slot.authChannel = identity.authChannel ?? session.channel;
            slot.dualChannel = identity.dualChannel;
            if (slot.process !== undefined || slot.starting !== undefined) {
                this.stopSlotProcess(slot, `Signed in account "${accountId}"; restarting ACP front.`);
            }
        }
        else {
            slot.email = email;
        }
        this.quota.clear();
        return {
            ok,
            email,
            ...(ok && slot.authChannel !== undefined ? { authChannel: slot.authChannel } : {}),
            ...(ok && slot.dualChannel ? { dualChannel: true } : {}),
            error: ok ? undefined : `agy exited with code ${String(outcome.code)} ${failureDetail()}`.trim(),
        };
    }
    /**
     * Abandon a pending sign-in.
     * @param accountId - account whose sign-in should stop.
     */
    cancelLogin(accountId) {
        this.loginGenerations.set(accountId, (this.loginGenerations.get(accountId) ?? 0) + 1);
        const starting = this.startingLogins.get(accountId);
        if (starting !== undefined) {
            this.startingLogins.delete(accountId);
            starting.terminate();
        }
        const session = this.logins.get(accountId);
        if (session === undefined)
            return;
        this.logins.delete(accountId);
        session.child.terminate();
    }
    /**
     * Mint a fresh 48-bit hex turn tag (`agy_<tag>_<n>`) disjoint from every
     * call id already issued by this runtime or present in `messages`, so
     * multi-turn tool calls and derived `<rootCallId>:ptc:<n>` sub-call ids
     * never collide within a durable session.
     */
    nextTurnTag(messages) {
        if (this.usedTurnTags.size > 4_096)
            this.usedTurnTags.clear();
        collectUsedTurnTags(messages, this.usedTurnTags);
        for (;;) {
            const candidate = randomBytes(6).toString('hex');
            if (!this.usedTurnTags.has(candidate)) {
                this.usedTurnTags.add(candidate);
                return candidate;
            }
        }
    }
}
function orchestratorAllowedByBase(orchestratorId, baseIds, disabled) {
    const lower = orchestratorId.toLowerCase();
    if (disabled.some(d => d.toLowerCase() === lower))
        return false;
    if (lower.includes('argon') || lower.includes('g1-pro')) {
        if (disabled.some(d => /argon/i.test(d)))
            return false;
        return baseIds.has('gemini-4-argon');
    }
    if (lower.includes('neon'))
        return baseIds.has('gemini-4-neon');
    if (lower === 'gemini-pro-orchestrator') {
        if (disabled.some(d => /carbon/i.test(d)))
            return false;
        return baseIds.has('gemini-4-carbon');
    }
    return true;
}
function collectUsedTurnTags(messages, into) {
    const recordId = (id) => {
        if (typeof id !== 'string')
            return;
        const match = /^agy_([0-9a-f]+)_/i.exec(id);
        if (match?.[1] !== undefined)
            into.add(match[1].toLowerCase());
    };
    for (const message of messages) {
        if (message.role === 'tool') {
            recordId(message.toolCallId);
        }
        else if (message.role === 'assistant') {
            for (const block of message.content) {
                if (block.type === 'tool-call')
                    recordId(block.id);
            }
        }
    }
}
/**
 * Clean a user-pasted Google OAuth authorization code or full callback URL.
 * Accepts bare codes (`4/0A...`), quoted codes, `code=...` query snippets,
 * or full `https://antigravity.google/oauth-callback?...` landing URLs.
 * @param raw - raw pasted input from the settings card.
 * @returns single-line string safe to feed into `agy acp --login` stdin.
 */
export function normalizeLoginCodeInput(raw) {
    const trimmed = raw.trim().replace(/^["'`]+|["'`]+$/g, '').trim();
    if (trimmed.length === 0)
        return '';
    // Full callback URL (keeps `state` & `code` intact for `agy` PKCE/state validation).
    const urlMatch = /https?:\/\/[^\s"'<>]+/.exec(trimmed);
    if (urlMatch !== null)
        return urlMatch[0];
    // Bare `code=...` query fragment copied from a URL.
    const codeParam = /(?:^|[?&])code=([^&\s]+)/i.exec(trimmed);
    if (codeParam?.[1] !== undefined) {
        try {
            return decodeURIComponent(codeParam[1]).replace(/[\r\n\s]+/g, '');
        }
        catch {
            return codeParam[1].replace(/[\r\n\s]+/g, '');
        }
    }
    return trimmed.replace(/[\r\n\s]+/g, '');
}
async function readLoginUrl(child, timeoutMs) {
    let buffer = '';
    let postPrompt = '';
    let foundUrl = false;
    const matchIn = (text) => /https:\/\/accounts\.google\.com\/[^\s"'<>]+/.exec(text)?.[0];
    const appendPost = (chunkText) => {
        postPrompt += chunkText;
        if (postPrompt.length > 4_096)
            postPrompt = postPrompt.slice(-4_096);
    };
    const onPostData = (chunk) => {
        appendPost(chunk.toString());
    };
    return new Promise((resolve) => {
        let settled = false;
        const finish = () => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            child.stdout.off('data', onInitialData);
            const url = matchIn(buffer) ?? matchIn(child.stderrTail()) ?? '';
            if (url.length > 0) {
                foundUrl = true;
                // Keep collecting post-prompt stdout until child exits because Windows
                // `agy.exe acp --login` prints token-exchange failures to stdout, not stderr.
                const promptEnd = buffer.indexOf(url) + url.length;
                const trailing = buffer.slice(promptEnd);
                const enterIdx = trailing.toLowerCase().indexOf('press enter:');
                if (enterIdx >= 0)
                    appendPost(trailing.slice(enterIdx + 'press enter:'.length));
                child.stdout.on('data', onPostData);
                void child.exited.then(() => { child.stdout.off('data', onPostData); }, () => { child.stdout.off('data', onPostData); });
            }
            const diag = redactSecrets([child.stderrTail().trim(), buffer.trim()].filter(Boolean).join(' ')).slice(0, 300);
            resolve({
                url,
                detail: foundUrl ? '' : diag,
                outputTail: () => redactSecrets(postPrompt.replace(/^[\r\n\s]+|[\r\n\s]+$/g, '')),
            });
        };
        const onInitialData = (chunk) => {
            buffer += chunk.toString();
            if (matchIn(buffer) !== undefined)
                finish();
        };
        const timer = setTimeout(finish, timeoutMs);
        child.stdout.on('data', onInitialData);
        void child.exited.then(finish, finish);
    });
}
function isUnknownModelFailure(error) {
    return error?.code === 'UNKNOWN_MODEL';
}
function isQuotaFailure(error) {
    const code = error?.code;
    if (code === 'QUOTA' || code === 'RATE_LIMIT')
        return true;
    const message = error instanceof Error ? error.message : String(error);
    return isModelCapacityFailure(message) || /quota|resource.?exhausted|limit reached|exceeded your|rate.?limit|429|too many requests/i.test(message);
}
/**
 * Whether a failure is agy reporting that the session's pinned model key no
 * longer exists in its refreshed catalog. Only a rebuilt session recovers, so
 * the caller treats it as recoverable rather than as a model answer.
 * @param error - the failure.
 * @returns true for the missing-model-key notice.
 */
function isMissingModelKeyFailure(error) {
    const message = error instanceof Error ? error.message : String(error);
    return /unknown model key/i.test(message) && /model not found/i.test(message);
}
/**
 * Identity of one model request: its message ids, system digest, model, and
 * purpose. DSH's request-retry layer repeats a failed step with the identical
 * request, which is exactly what this key recognizes.
 * @param options - the request.
 * @param system - its system text.
 * @returns the opaque key.
 */
/**
 * Identity of the user turn one request belongs to: every step that answers the
 * same latest user message shares it, a new user message starts a new one.
 * @param options - the request.
 * @param messages - its history without the system prompt.
 * @returns purpose, model, and the id of the latest user message.
 */
function userTurnKey(options, messages) {
    let lastUser = '';
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (message.role === 'user') {
            lastUser = String(message.id ?? '');
            break;
        }
    }
    return `${String(options.purpose ?? '')}|${options.model}|${lastUser}`;
}
/**
 * ACP `clientInfo.version` derived from the `agy --version` text.
 * @param version - version text reported by the preflight.
 * @returns its `major.minor.patch`, or the fallback version when it carries none.
 */
export function acpClientVersion(version) {
    return /(\d+\.\d+\.\d+)/u.exec(version)?.[1] ?? FALLBACK_ACP_CLIENT_VERSION;
}
/** Compact signal list for logs, e.g. `score 4: fast_decode+2, block_cache+2`. */
function describeVerdict(verdict) {
    return `score ${verdict.score}: ${verdict.signals.map(signal => `${signal.kind}+${signal.points}`).join(', ') || 'no signals'}`;
}
function reanswerKey(options, system) {
    return `${String(options.purpose ?? '')}|${options.model}|${digest(system)}|${messageIds(options.messages).join(',')}`;
}
/**
 * Stable failure code of an error. Errors raised inside the plugin already
 * carry one; anything else is classified through {@link mapError}, so a plain
 * transport failure is judged by the same wording the transcript would show.
 * @param error - the failure.
 * @returns the code, or undefined when none can be derived.
 */
function failureCode(error) {
    const own = error?.code;
    if (typeof own === 'string' && own.length > 0)
        return own;
    const mapped = mapError(error);
    return typeof mapped.code === 'string' && mapped.code.length > 0 ? mapped.code : undefined;
}
/**
 * Parse a duration such as `41.2s`, `45m`, or `2h3m4s` into milliseconds.
 * @param text - the duration token.
 * @returns the duration, or undefined when the token is not one.
 */
function parseDurationMs(text) {
    const match = /^(?:(\d+(?:\.\d+)?)h)?(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?$/i.exec(text.trim());
    if (match === null)
        return undefined;
    const [, hours, minutes, seconds] = match;
    if (hours === undefined && minutes === undefined && seconds === undefined)
        return undefined;
    const ms = (Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0)) * 1000;
    return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}
/**
 * Delay upstream asked the caller to wait before retrying, when it stated one
 * in relative terms (`retry in 41.2s`, `reset after 2h3m4s`, `resets in 45m`,
 * `"retryDelay": "41s"`).
 * @param error - the failure.
 * @returns the delay in milliseconds, or undefined when unstated.
 */
function retryAfterMsFromError(error) {
    const message = error instanceof Error ? error.message : String(error);
    const quoted = /"retryDelay"\s*:\s*"([^"]+)"/i.exec(message)?.[1];
    if (quoted !== undefined) {
        const ms = parseDurationMs(quoted);
        if (ms !== undefined)
            return ms;
    }
    const relative = /(?:retry|resets?)\s+(?:after|in)\s+((?:\d+(?:\.\d+)?[hms])+)/i.exec(message)?.[1];
    return relative === undefined ? undefined : parseDurationMs(relative);
}
/**
 * Reset time an error reports, as an ISO timestamp. A stated absolute reset
 * wins; a relative delay is converted to `now + delay`.
 * @param error - the failure.
 * @returns the ISO reset timestamp, or undefined when unstated.
 */
function resetTimeFromError(error) {
    const message = error instanceof Error ? error.message : String(error);
    const absolute = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/.exec(message)?.[0];
    if (absolute !== undefined)
        return absolute;
    const delayMs = retryAfterMsFromError(error);
    return delayMs === undefined ? undefined : new Date(Date.now() + delayMs).toISOString();
}
function canonicalizeExistingDir(dir) {
    if (dir === undefined || dir.length === 0)
        return undefined;
    try {
        if (!existsSync(dir) || !statSync(dir).isDirectory())
            return undefined;
        try {
            return realpathSync(dir);
        }
        catch {
            return dir;
        }
    }
    catch {
        return undefined;
    }
}
function formatPermissionDenialContinuation(denials, sessionCwd) {
    const mode = denials[0]?.sandboxMode ?? 'workspace-write';
    const summary = denials.map(d => `${d.tool} (${d.reason})`).join('; ');
    const guidance = mode === 'read-only'
        ? 'This session is in read-only mode: file modifications and shell commands are disabled. Use only read/search tools (or allowed `mcp_dsh_*` tools) and answer the user directly.'
        : `This session is in workspace-write mode: file modifications are restricted to the session workspace${sessionCwd !== undefined ? ` (\`${sessionCwd}\`)` : ''} and configured writable roots. Do not write outside those directories; stay within the workspace or explain the restriction to the user.`;
    return `[HARNESS_SANDBOX_NOTICE] Native tool call refused by DSH sandbox policy: ${summary}. ${guidance}`;
}
function buildWritableRoots(effectiveCwd, sessionContext) {
    const candidates = [
        effectiveCwd,
        sessionContext.workspaceRoot,
        ...(sessionContext.additionalWritableRoots ?? []),
        tmpdir(),
        ...(process.platform === 'win32' ? [] : ['/tmp', '/private/tmp']),
    ];
    const roots = [];
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.trim().length > 0 && !roots.includes(candidate)) {
            roots.push(candidate);
        }
    }
    return roots;
}
function messageIds(messages) {
    return messages.map(m => m.id ?? '');
}
function turnSettled(turn, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    return (async () => {
        while ((turn.events.size > 0 || !turn.finished) && Date.now() < deadline) {
            const head = turn.events.peek();
            if (head?.kind === 'done' || head?.kind === 'error')
                return;
            await delay(100);
        }
    })();
}
/**
 * Map transport and agent failures onto stable DSH failure codes.
 * @param error - the failure.
 * @returns an LlmError.
 */
export function mapError(error) {
    if (error instanceof LlmError)
        return error;
    const rawMessage = error instanceof Error ? error.message : String(error);
    const message = redactSecrets(rawMessage);
    if (error instanceof JsonRpcClosedError)
        return new LlmError(labeled('TRANSPORT', `Antigravity ACP link closed: ${message}`), 'TRANSPORT', { cause: error });
    if (isModelCapacityFailure(message)) {
        return new LlmError(labeled('QUOTA', message), 'QUOTA', { cause: error });
    }
    if (isVerificationText(message)) {
        return new LlmError(labeled('AUTH', `Antigravity 需要完成账号验证，请到插件设置页账号卡片点击「前往验证」：${message}`), 'AUTH', { cause: error });
    }
    if (isTosSuspensionText(message)) {
        return new LlmError(labeled('AUTH', `当前 Antigravity 账号因服务条款（ToS）被停用，请切换其他账号或在设置页提交申诉：${message}`), 'AUTH', { cause: error });
    }
    if (/authentication required|not logged in|not signed in|unauthenticated|sign in|\binvalid_grant\b|\bunauthorized_client\b|\binvalid_client\b|\bGOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT\b|\bUNSUPPORTED_CLIENT\b|\bSUBSCRIPTION_REQUIRED\b|you do not have a valid license of this product/i.test(message)) {
        return new LlmError(labeled('AUTH', message), 'AUTH', { cause: error });
    }
    if (/quota|resource.?exhausted|limit reached|exceeded your/i.test(message))
        return new LlmError(labeled('QUOTA', message), 'QUOTA', { cause: error });
    if (/rate.?limit|429|too many requests|overloaded|capacity/i.test(message))
        return new LlmError(labeled('RATE_LIMIT', message), 'RATE_LIMIT', { cause: error });
    if (/context|too long|token limit|maximum.*tokens/i.test(message))
        return new LlmError(labeled('CONTEXT_WINDOW_EXCEEDED', message), 'CONTEXT_WINDOW_EXCEEDED', { cause: error });
    if (/timeout|timed out|deadline/i.test(message))
        return new LlmError(labeled('TIMEOUT', message), 'TIMEOUT', { cause: error });
    if (error instanceof JsonRpcRemoteError)
        return new LlmError(labeled('SERVER', `Antigravity: ${message}`), 'SERVER', { cause: error });
    return new LlmError(labeled('TRANSPORT', message), 'TRANSPORT', { cause: error });
}
function summarizeStepBatchUsage(batch) {
    const decodeMs = Math.round(batch.steps.reduce((sum, step) => sum + (step.streamSeconds ?? 0), 0) * 1_000);
    const lastStep = batch.steps[batch.steps.length - 1];
    if (batch.steps.length > 1 && lastStep !== undefined) {
        const sumOut = batch.usage.outputTokens ?? 0;
        const sumThought = batch.usage.thoughtTokens ?? 0;
        const latestUsage = {
            inputTokens: lastStep.inputTokens,
            outputTokens: sumOut,
            cachedReadTokens: lastStep.cachedReadTokens,
            cachedWriteTokens: lastStep.cachedWriteTokens,
            thoughtTokens: sumThought,
            totalTokens: lastStep.inputTokens + lastStep.cachedReadTokens + lastStep.cachedWriteTokens + sumOut,
        };
        return { usage: latestUsage, calls: 1, ...decodeMs > 0 ? { decodeMs } : {} };
    }
    return { usage: batch.usage, calls: batch.calls, ...decodeMs > 0 ? { decodeMs } : {} };
}
