/**
 * The ACP session layer: one conversation's binding state, how a prompt is
 * split into replayed history and fresh input, the MCP attachment shared by
 * `session/new` and `session/load`, and the model/effort selection that follows
 * a session opening.
 *
 * Nothing here owns runtime state: callers pass the tenant registry, catalog,
 * and logging through explicit ports so both session-open paths stay one code
 * path.
 * @module dsh-llm-antigravity-acp/acp-session
 */
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { LlmError } from '@deepseek-ai/dsh-llm';
import { nearestEffort } from './catalog.js';
import { EFFORTS } from './config.js';
import { bridgeSystemPrompt, canIncrementallyUpdateSystem, MCP_SERVER_NAME, nativeBridgeSystemPrompt } from './history.js';
import { labeled } from './labels.js';
import { recordReportedToolCall } from './tool-bridge.js';
import { digest } from './util.js';
/** Purpose of the conversation serving the user-visible turn rather than an auxiliary call. */
export const MAIN_PURPOSE = 'main';
/** Fresh bookkeeping for one ACP session. */
export function freshReanswer() {
    return { rounds: 0, key: undefined, blocks: [], blocksAreReplay: false, granted: 0, awaiting: false, freshSession: false };
}
/** Snapshot the conflict, identity, and liveness facts the permission gate reads. */
export function permissionState(conv) {
    return {
        sessionId: conv.sessionId,
        tenantKey: conv.tenantKey,
        turnLive: conv.turn !== undefined && !conv.turn.finished,
        engineMode: conv.engineMode ?? 'bridge',
        sandboxMode: conv.sandboxMode,
        sessionCwd: conv.sessionCwd,
        writableRoots: conv.writableRoots,
        reportedToolCalls: conv.reportedToolCalls,
        advertisedToolNames: conv.advertisedToolNames,
        activeToolNames: conv.toolNames,
    };
}
/**
 * Whether one message is this provider's own earlier output rather than new input.
 * @param message - request message to classify.
 * @param provider - provider id this runtime answers for.
 * @param issuedIds - tool call ids this provider's turns issued.
 * @returns true for the model's own assistant text and for results of its own tool calls.
 */
export function isOwnMessage(message, provider, issuedIds) {
    if (message.role === 'assistant')
        return message.source.kind === 'model' && message.source.provider === provider;
    if (message.role === 'tool')
        return issuedIds.has(message.toolCallId);
    return false;
}
/**
 * Drop the provider's own trailing assistant/tool messages and decide whether
 * what remains is new input for the same ACP session.
 * @param messages - candidate messages after the session's already-known prefix.
 * @param isOwn - classifies one message as the provider's own earlier output.
 * @returns the new input messages, or `[]` when there is nothing new to send.
 */
export function pendingInput(messages, isOwn) {
    let skip = 0;
    while (skip < messages.length && isOwn(messages[skip]))
        skip++;
    const rest = messages.slice(skip);
    return rest.every(m => m.role === 'user' || m.role === 'developer' || m.role === 'system') ? rest : [];
}
/**
 * Whether this ACP session already owns a prefix of the request history.
 * @param conv - conversation holding the known ids and system digest.
 * @param system - request system text.
 * @param messages - full request history.
 * @returns true when the session may be continued incrementally.
 */
export function historyPrefixIntact(conv, system, messages) {
    if (conv.knownIds === undefined)
        return false;
    const systemIntact = conv.systemHash === digest(system)
        || canIncrementallyUpdateSystem(conv.leadingSystemText ?? conv.lastSystemText, system);
    if (!systemIntact)
        return false;
    const known = conv.knownIds;
    return known.length <= messages.length
        && known.every((id, index) => messages[index]?.id === id);
}
/**
 * Decide whether the request continues the live ACP session with fresh input or
 * must rebuild it by replaying the harness history.
 * @param conv - conversation bound to the session.
 * @param system - request system text.
 * @param messages - full request history.
 * @param provider - provider id this runtime answers for.
 * @returns the prompt plan.
 */
export function planPrompt(conv, system, messages, provider) {
    const reusable = conv.sessionId !== undefined
        && !conv.dirty
        && conv.purpose === MAIN_PURPOSE
        && historyPrefixIntact(conv, system, messages);
    if (reusable) {
        const known = conv.knownIds;
        const input = pendingInput(messages.slice(known.length), message => isOwnMessage(message, provider, conv.issuedIds));
        if (input.length > 0)
            return { rebuild: false, history: [], input };
    }
    let cut = messages.length;
    while (cut > 0) {
        const role = messages[cut - 1]?.role;
        if (role !== 'user' && role !== 'developer' && role !== 'system')
            break;
        cut--;
    }
    return { rebuild: true, history: messages.slice(0, cut), input: messages.slice(cut) };
}
/**
 * Reserve the conversation's MCP tenant and build the listener pair both
 * `session/new` and `session/load` install. The caller assigns
 * `advertisedTools`/`knownTools` first, because that differs between a fresh
 * and a resumed session.
 * @param conv - conversation the session belongs to.
 * @param port - runtime state the mount borrows.
 * @returns the MCP endpoints, the system prompt suffix, and the session listener.
 */
export function mountBridge(conv, port) {
    const attachMcp = conv.advertisedTools.length > 0 || conv.purpose === MAIN_PURPOSE;
    const tenantKey = attachMcp ? randomBytes(16).toString('hex') : undefined;
    const tenantSecret = tenantKey !== undefined ? randomBytes(24).toString('hex') : undefined;
    const mcpServers = tenantKey !== undefined && tenantSecret !== undefined
        ? [{ type: 'http', name: MCP_SERVER_NAME, url: `${port.bridgeUrl}/${tenantKey}`, headers: [{ name: 'Authorization', value: `Bearer ${tenantSecret}` }] }]
        : [];
    conv.tenantKey = tenantKey;
    conv.tenantSecret = tenantSecret;
    if (tenantKey !== undefined)
        port.registerTenant(tenantKey, conv);
    const listener = {
        onUpdate: (update) => {
            if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
                conv.configOptions = update.configOptions;
                port.observeConfigOptions(update.configOptions);
            }
            if (recordReportedToolCall(conv, update) === 'conflict') {
                port.warn(`antigravity-acp: agent reported conflicting identity for tool call ${String(update.toolCallId)}`);
            }
            conv.turn?.onUpdate(update);
        },
        onPermission: request => port.permission(request),
    };
    const mode = port.engineMode ?? conv.engineMode ?? 'bridge';
    const cloak = port.promptCloak ?? conv.promptCloak ?? false;
    const systemAppend = mode === 'native'
        ? nativeBridgeSystemPrompt(port.system, port.toolContracts, conv.sessionCwd, cloak, port.userHome)
        : bridgeSystemPrompt(port.system, port.toolContracts, cloak);
    return { mcpServers, systemAppend, listener };
}
/**
 * Drop a conversation's bridge attachment after `session/new` or `session/load`
 * failed, releasing the tenant slot before the key is cleared.
 * @param conv - conversation whose attachment is discarded.
 * @param releaseTenant - revokes the tenant in the runtime and the bridge.
 */
export function detachBridge(conv, releaseTenant) {
    releaseTenant(conv);
    conv.tenantKey = undefined;
    conv.tenantSecret = undefined;
    conv.advertisedTools = [];
    conv.advertisedToolNames.clear();
    conv.knownTools.clear();
}
/** Writes per option: the first switch, plus one retry when the read-back still differs. */
const CONFIG_CONFIRM_ATTEMPTS = 2;
function configOption(options, kind) {
    return options.find(o => o.id === kind || o.category === kind);
}
/**
 * Value the agent reports for one option. A missing `currentValue` means the
 * agent did not report the option, so the conversation cache is the fallback.
 */
function reportedValue(option, cached) {
    return option?.currentValue !== undefined ? option.currentValue : cached;
}
/**
 * Switch one option until `configOptions` reports `target`. A read-back that
 * already matches is left untouched. A write whose read-back reports another
 * value is repeated once; the step then fails without recording `target`.
 * @returns whether a write was issued.
 */
async function confirmConfigOption(conv, proc, sessionId, kind, target, cached, configId, port) {
    if (reportedValue(configOption(conv.configOptions, kind), cached) === target)
        return false;
    let option = configOption(conv.configOptions, kind);
    let id = option?.id ?? configId;
    for (let attempt = 0; attempt < CONFIG_CONFIRM_ATTEMPTS; attempt++) {
        conv.configOptions = await proc.setConfigOption(sessionId, id, target).catch((error) => { throw port.fail(error); });
        option = configOption(conv.configOptions, kind);
        // An agent that does not report the option cannot confirm it either way; only a
        // reported value that differs is a failed switch.
        if (option?.currentValue === undefined || option.currentValue === target)
            return true;
        if (option?.id !== undefined)
            id = option.id;
    }
    const actual = option?.currentValue === undefined ? 'undefined' : option.currentValue;
    throw new LlmError(labeled('INVALID_MODEL_CONFIG', `Antigravity kept ${kind} at "${actual}" after switching to "${target}"`), 'INVALID_MODEL_CONFIG');
}
/**
 * Point the ACP session at the requested model and reasoning level. agy replaces
 * the whole option list on each switch, so every step re-reads it. The read-back
 * `currentValue` is authoritative and is recorded only when it equals the request.
 * @param conv - conversation bound to the session.
 * @param proc - its ACP front.
 * @param model - requested model id.
 * @param effort - resolved reasoning effort.
 * @param port - runtime hooks.
 * @returns whether the session was reconfigured.
 */
export async function applyModelAndEffort(conv, proc, model, effort, port) {
    const sessionId = conv.sessionId;
    const modelOption = configOption(conv.configOptions, 'model');
    if (modelOption?.options !== undefined && modelOption.options.length === 0) {
        throw new LlmError(labeled('TRANSPORT', 'Antigravity returned an empty model catalog for this ACP session (likely a transient upstream timeout); rebuilding session to retry.'), 'TRANSPORT');
    }
    if (modelOption?.options !== undefined && !modelOption.options.some(o => o.value === model)) {
        throw new LlmError(labeled('UNKNOWN_MODEL', `Antigravity does not offer model "${model}" to this account; available: ${modelOption.options.map(o => o.value).join(', ')}`), 'UNKNOWN_MODEL');
    }
    const modelSwitched = await confirmConfigOption(conv, proc, sessionId, 'model', model, conv.model, modelOption?.id ?? 'model', port);
    const levelOption = configOption(conv.configOptions, 'thought_level');
    const selectable = port.selectableEfforts(model);
    let levelSwitched = false;
    let effectiveEffort = effort;
    if (selectable.length > 0 && levelOption !== undefined) {
        const offered = levelOption.options
            ?.map(o => o.value)
            .filter((v) => EFFORTS.includes(v)) ?? [];
        effectiveEffort = offered.length > 0 && !offered.includes(effort)
            ? nearestEffort(effort, offered)
            : effort;
        levelSwitched = await confirmConfigOption(conv, proc, sessionId, 'thought_level', effectiveEffort, conv.effort, levelOption.id, port);
    }
    conv.model = model;
    conv.effort = effectiveEffort;
    return modelSwitched || levelSwitched;
}
const LOG_TAIL_MAX_BYTES = 256 * 1024;
function readFileTailUtf8(filePath, maxBytes = LOG_TAIL_MAX_BYTES) {
    if (!existsSync(filePath))
        return undefined;
    let fd;
    try {
        fd = openSync(filePath, 'r');
        const size = fstatSync(fd).size;
        if (size <= 0)
            return '';
        const length = Math.min(size, maxBytes);
        const offset = Math.max(0, size - length);
        const buf = Buffer.allocUnsafe(length);
        const read = readSync(fd, buf, 0, length, offset);
        return buf.subarray(0, read).toString('utf8');
    }
    catch {
        return undefined;
    }
    finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            }
            catch { /* ignore */ }
        }
    }
}
/**
 * Inspect `agy acp`'s front router log (`<logFile>`) and per-session worker log
 * (`<logFile>.<pid>`) immediately after `session/new` or `session/load` settles.
 *
 * When `/v1internal:listExperiments` fails transiently (e.g. `EOF`, HTTP 500),
 * `agy 1.5.27` still succeeds on `session/new` / `session/load` and completes
 * MCP `initialize` + `tools/list`, while silently stripping all `mcp_dsh_*`
 * declarations (on `session/load`) or falling back from `--agent dsh-bridge`
 * to its default 12 built-in tools permanently in SQLite (on `session/new`).
 * @param logFile - path passed via `--log-file` to `agy acp`.
 * @param sessionId - ACP session id returned by `session/new` or `session/load`.
 * @param engineMode - active DSH engine mode (`bridge` or `native`).
 * @returns whether the worker booted with customization flags & bridge agent intact.
 */
export function inspectSessionBootHealth(logFile, sessionId, engineMode) {
    if (logFile === undefined || logFile.length === 0 || sessionId.length === 0)
        return { ok: true };
    const frontTail = readFileTailUtf8(logFile);
    if (frontTail === undefined || frontTail.length === 0)
        return { ok: true };
    // Narrow to the current front process segment when logs were appended across restarts.
    const frontStart = frontTail.lastIndexOf('Starting ACP front');
    const frontSegment = frontStart >= 0 ? frontTail.slice(frontStart) : frontTail;
    // Under `--process-per-session`, map `sessionId` -> worker number -> worker PID -> `<logFile>.<pid>`.
    const workerPidByNum = new Map();
    const startedRe = /front: started worker (\d+) \(pid (\d+)\)/g;
    let match;
    while ((match = startedRe.exec(frontSegment)) !== null) {
        if (match[1] !== undefined && match[2] !== undefined)
            workerPidByNum.set(match[1], match[2]);
    }
    let workerNum;
    const servedMarker = `front: session ${sessionId} served by worker `;
    const servedAt = frontSegment.lastIndexOf(servedMarker);
    if (servedAt >= 0) {
        const rest = frontSegment.slice(servedAt + servedMarker.length);
        const numMatch = /^(\d+)/.exec(rest);
        if (numMatch?.[1] !== undefined)
            workerNum = numMatch[1];
    }
    const workerPid = workerNum !== undefined ? workerPidByNum.get(workerNum) : undefined;
    const workerLogPath = workerPid !== undefined ? `${logFile}.${workerPid}` : logFile;
    const workerText = workerLogPath === logFile ? frontSegment : readFileTailUtf8(workerLogPath);
    if (workerText === undefined || workerText.length === 0)
        return { ok: true };
    // Inspect only lines from the latest `session/new` or `session/load` handled by this worker.
    const newAt = workerText.lastIndexOf('ACP Request received: session/new');
    const loadAt = workerText.lastIndexOf('ACP Request received: session/load');
    const reqStart = Math.max(newAt, loadAt);
    const relevant = reqStart >= 0 ? workerText.slice(reqStart) : workerText;
    let experimentFailureDetail;
    let pluginsDisabledDetail;
    let modelCatalogFailureDetail;
    let bridgeFallbackDetail;
    for (const rawLine of relevant.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.length === 0)
            continue;
        if (engineMode === 'bridge' && line.includes('Agent "dsh-bridge" not found')) {
            bridgeFallbackDetail = line.slice(-200);
        }
        if (line.includes('Failed to poll ListExperiments:')) {
            // Pre-auth bootstrap always logs "You are not logged into Antigravity." before OAuth loads; ignore it.
            if (!line.includes('You are not logged into Antigravity')) {
                experimentFailureDetail = line.slice(-200);
            }
        }
        else if (line.includes('[Admin Control] Plugins disabled by admin controls: true')) {
            pluginsDisabledDetail = line.slice(-200);
        }
        else if (line.includes('[Admin Control] Plugins disabled by admin controls: false')) {
            pluginsDisabledDetail = undefined;
        }
        else if (line.includes('Mendel flags or policy changed')) {
            // Only a genuinely hydrated Mendel update clears a prior ListExperiments failure;
            // agy 1.5.30+ also logs this line with `admin_disabled=true` / `mendel_stale=true`
            // when ListExperiments fails and falls back to restrictive defaults.
            const isDegradedFallback = /admin_disabled=true|admin_unknown=true|mendel_stale=true/i.test(line);
            if (!isDegradedFallback) {
                experimentFailureDetail = undefined;
            }
        }
        if (line.includes('Failed to poll FetchAvailableModels:')
            || line.includes('Cache(availableModels): Singleflight refresh failed:')
            || line.includes('failed to get model config:')) {
            if (!line.includes('You are not logged into Antigravity')) {
                modelCatalogFailureDetail = line.slice(-200);
            }
        }
        else if (line.includes('v1internal:fetchAvailableModels')
            || line.includes('Advertising available models to client:')) {
            modelCatalogFailureDetail = undefined;
        }
    }
    if (bridgeFallbackDetail !== undefined) {
        return { ok: false, reason: 'bridge-agent-fallback', detail: bridgeFallbackDetail };
    }
    if (experimentFailureDetail !== undefined) {
        return { ok: false, reason: 'list-experiments-failed', detail: experimentFailureDetail };
    }
    if (pluginsDisabledDetail !== undefined) {
        return { ok: false, reason: 'list-experiments-failed', detail: pluginsDisabledDetail };
    }
    if (modelCatalogFailureDetail !== undefined) {
        return { ok: false, reason: 'model-catalog-failed', detail: modelCatalogFailureDetail };
    }
    return { ok: true };
}
