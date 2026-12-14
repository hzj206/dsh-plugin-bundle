const HISTORY_OPEN = '<dsh_history>\n';
const HISTORY_CLOSE = '\n</dsh_history>\n\n';
const SEPARATOR = '\n\n';
const GAP = Buffer.byteLength(SEPARATOR);
// Charge a separator to each row and refund the first one in the envelope.
const ENVELOPE = Buffer.byteLength(HISTORY_OPEN + HISTORY_CLOSE) - GAP;
/** Deliberately carries no message text, attachment identifiers or tool data. */
export class ReplayIntegrityError extends Error {
    overTextBudget;
    constructor(overTextBudget = false) {
        super('The ACP prompt cannot fit its text budget without losing required context.');
        this.overTextBudget = overTextBudget;
        this.name = 'ReplayIntegrityError';
    }
}
function textBytes(blocks) {
    return blocks.reduce((n, b) => n + (b.type === 'text' ? Buffer.byteLength(b.text) : 0), 0);
}
/** Check the actual wire blocks, including any prefixes added after replay planning. */
export function assertPromptBudget(blocks, maxBytes) {
    const bytes = textBytes(blocks);
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || bytes > maxBytes)
        throw new ReplayIntegrityError();
    return bytes;
}
/** Group one assistant step and all of its matching results, even across intervening notices. */
function groupToolSteps(rows) {
    const calls = new Map();
    const steps = new Map();
    for (const row of rows) {
        const m = row.message;
        if (m.role === 'assistant') {
            for (const block of m.content)
                if (block.type === 'tool-call')
                    calls.set(block.id, row);
        }
        else if (m.role === 'tool') {
            const call = calls.get(m.toolCallId);
            if (!call)
                continue;
            calls.delete(m.toolCallId);
            const step = steps.get(call) ?? [call];
            step.push(row);
            steps.set(call, step);
            steps.set(row, step);
        }
    }
    return steps;
}
/**
 * Select rows, never slices of a transcript. Only tool bodies and oversized
 * call arguments can be replaced by explicitly marked excerpts or receipts.
 * Keep the original order on output; priority affects admission, not chronology.
 */
export function planReplayText(history, input, maxBytes, policy, shortenTool, compactCall) {
    const live = new Set(input);
    const selected = new Map();
    const reducedCalls = new Set();
    let remaining = maxBytes;
    const liveCost = (group) => textBytes(group.blocks) + GAP;
    const historyCost = (text) => Buffer.byteLength(text) + GAP;
    const liveBytes = input.reduce((n, group) => n + liveCost(group), -GAP);
    const historyBytes = history.reduce((n, row) => n + historyCost(row.text), history.length ? ENVELOPE : 0);
    let omission = '';
    if (liveBytes + historyBytes <= maxBytes) {
        for (const row of history)
            selected.set(row, row.text);
    }
    else {
        if (policy.requireComplete || policy.requireText)
            throw new ReplayIntegrityError(true);
        remaining -= liveBytes;
        if (policy.protectTask) {
            // All live instructions remain verbatim. Only known replaceable notices
            // are optional; in particular an opaque producer is NOT disposable.
            for (const group of input) {
                if (group.kind !== 'notice')
                    continue;
                live.delete(group);
                remaining += liveCost(group);
            }
            if (!live.size)
                remaining -= GAP; // no first separator to refund
        }
        if (remaining < 0)
            throw new ReplayIntegrityError();
        const available = () => remaining - (selected.size ? 0 : ENVELOPE);
        const take = (row, text = row.text) => {
            if (selected.has(row))
                return true;
            const cost = historyCost(text);
            if (cost > available())
                return false;
            remaining = available() - cost;
            selected.set(row, text);
            return true;
        };
        const steps = groupToolSteps(history);
        const visited = new Set();
        const takeStep = (step, compact = false) => {
            // Stage the entire step before committing ANY part of it. Reserve every
            // result first, then spend slack on expanding excerpts newest-first.
            const results = new Map();
            for (const { message } of step) {
                if (message.role === 'tool')
                    results.set(message.toolCallId, message.isError === true);
            }
            const projected = step.map(item => {
                visited.add(item);
                if (!compact || item.message.role !== 'assistant')
                    return item.text;
                const receipt = compactCall(item.message, results);
                return historyCost(receipt) < historyCost(item.text) ? receipt : item.text;
            });
            const fixed = step.reduce((n, item, i) => n + (item.message.role === 'tool' ? GAP : historyCost(projected[i])), 0);
            const share = Math.floor((available() - fixed) / Math.max(1, results.size));
            const cap = Math.min(share, 4096, Math.max(192, Math.floor(maxBytes / 16)));
            const excerpts = step.map((item, i) => {
                if (item.message.role !== 'tool' || (!compact && Buffer.byteLength(item.text) <= cap))
                    return projected[i];
                const shorter = shortenTool(item.message, cap, compact);
                return shorter && historyCost(shorter) < historyCost(item.text) ? shorter : item.text;
            });
            if (excerpts.reduce((n, text) => n + historyCost(text), 0) > available())
                return false;
            step.forEach((item, i) => {
                take(item, excerpts[i]);
                if (item.message.role === 'assistant' && item.text !== excerpts[i]) {
                    for (const result of steps.get(item) ?? [])
                        if (result.message.role === 'tool')
                            reducedCalls.add(result);
                }
            });
            return true;
        };
        let floor = 0;
        if (policy.protectTask) {
            // The runtime records the latest delivered system snapshot for future
            // deltas. It cannot be allowed to silently diverge from the wire.
            for (const kind of ['system', 'rules', 'checkpoint', 'task']) {
                if (input.some(group => group.kind === kind))
                    continue;
                const required = history.findLast(row => row.kind === kind);
                if (required && !take(required))
                    throw new ReplayIntegrityError();
            }
            // On a continuation, every result since the most recent assistant step
            // is a receipt for work already attempted. Never emit a bare "Continue"
            // or just the final member of a parallel batch. Notices may be interleaved.
            const active = new Set();
            if (!input.some(group => group.kind === 'task')) {
                for (let i = history.length - 1; i >= 0; i--) {
                    const row = history[i];
                    if (row.kind === 'task' || row.message.role === 'assistant')
                        break;
                    if (row.message.role !== 'tool' || active.has(row))
                        continue;
                    for (const member of steps.get(row) ?? [row])
                        active.add(member);
                }
            }
            if (active.size) {
                const batch = [...active];
                if (!takeStep(batch) && !takeStep(batch, true))
                    throw new ReplayIntegrityError();
            }
            else {
                const latest = history.findLast(row => row.message.role === 'tool');
                if (latest) {
                    const batch = steps.get(latest) ?? [latest];
                    if (!takeStep(batch))
                        takeStep(batch, true);
                }
            }
            // Protect as many recent human turns as possible. Do not backfill stale
            // assistant fragments from before the first excluded human turn.
            for (let i = history.length - 1; i >= 0; i--) {
                const row = history[i];
                if (row.kind === 'task' && !take(row)) {
                    floor = i + 1;
                    break;
                }
            }
        }
        for (let i = history.length - 1; i >= floor; i--) {
            const row = history[i];
            if (selected.has(row) || visited.has(row) || (policy.protectTask && row.kind === 'notice'))
                continue;
            if (!takeStep(steps.get(row) ?? [row]) && !policy.protectTask)
                break;
        }
        // A single oversized catalog must not force the loss of every small
        // historical reminder. Restore them if no tool text would be displaced.
        let expansionCost = 0;
        for (const [row, text] of selected) {
            if (row.message.role === 'tool' && row.text !== text)
                expansionCost += historyCost(row.text) - historyCost(text);
        }
        for (let i = input.length - 1; i >= 0; i--) {
            const group = input[i];
            if (live.has(group))
                continue;
            const cost = liveCost(group) - (live.size ? 0 : GAP);
            if (cost > remaining - expansionCost)
                continue;
            remaining -= cost;
            live.add(group);
        }
        if (policy.protectTask) {
            for (let i = history.length - 1; i >= floor; i--) {
                const row = history[i];
                if (row.kind === 'notice' && historyCost(row.text) <= available() - expansionCost)
                    take(row);
            }
        }
        const dropped = history.length - selected.size;
        if (dropped > 0) {
            const note = `[Earlier ${dropped} history messages omitted to fit the context replay budget]`;
            if (historyCost(note) <= available()) {
                remaining = available() - historyCost(note);
                omission = note;
            }
        }
        for (let i = history.length - 1; i >= 0 && remaining > 0; i--) {
            const row = history[i];
            const excerpt = selected.get(row);
            if (excerpt === undefined || excerpt === row.text || row.message.role !== 'tool')
                continue;
            const size = Buffer.byteLength(excerpt) + remaining;
            const larger = Buffer.byteLength(row.text) <= size ? row.text : shortenTool(row.message, size);
            if (larger !== undefined) {
                selected.set(row, larger);
                remaining = size - Buffer.byteLength(larger);
            }
        }
    }
    const parts = omission ? [omission] : [];
    const kept = [];
    let truncatedToolResults = 0;
    let reducedNotices = input.length - live.size;
    for (const row of history) {
        const text = selected.get(row);
        if (text === undefined) {
            if (row.kind === 'notice')
                reducedNotices++;
            continue;
        }
        kept.push(row.message);
        if (row.message.role === 'tool' && (text !== row.text || reducedCalls.has(row)))
            truncatedToolResults++;
        parts.push(text);
    }
    const blocks = [];
    if (parts.length)
        blocks.push({ type: 'text', text: `${HISTORY_OPEN}${parts.join(SEPARATOR)}${HISTORY_CLOSE}` });
    let first = true;
    for (const group of input) {
        if (!live.has(group))
            continue;
        if (!first)
            blocks.push({ type: 'text', text: SEPARATOR });
        for (const block of group.blocks)
            blocks.push(block);
        first = false;
    }
    if (first)
        throw new ReplayIntegrityError();
    return { blocks, kept, droppedMessages: history.length - kept.length, truncatedToolResults, reducedNotices };
}
