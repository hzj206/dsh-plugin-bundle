/**
 * Account slots: everything one configured account owns at runtime — its
 * sandbox layout, its environment overlay, its preflight facts, and its ACP
 * front. Pool, catalog, and host services stay with the runtime; only state and
 * rules that read the slot alone live here.
 * @module dsh-llm-antigravity-acp/slots
 */
import { accountEnv } from './accounts.js';
/**
 * A fresh, idle slot for one account: its layout, its environment, and empty
 * process/preflight/entitlement state.
 * @param layout - account layout the slot serves.
 * @returns the new slot.
 */
export function newSlot(layout, platform = process.platform) {
    return {
        layout,
        env: accountEnv(layout, platform),
        preflight: undefined,
        preflightPromise: undefined,
        preflightBinarySig: undefined,
        process: undefined,
        startingProcess: undefined,
        starting: undefined,
        generation: 0,
        engineMode: undefined,
        frontCwd: undefined,
        state: 'idle',
        error: undefined,
        readyAt: 0,
        email: undefined,
        hasRefreshToken: false,
        authChannel: undefined,
        dualChannel: false,
        verificationRequired: false,
        verificationUrl: undefined,
        subscriptionTier: undefined,
        subscriptionName: undefined,
        availableModels: undefined,
        acpModels: undefined,
        effortsByModel: undefined,
        maxTokensByModel: undefined,
        disabledModels: undefined,
        argonSharedWithGemini: undefined,
        authError: undefined,
        projectId: undefined,
        consumerTrack: undefined,
        rawModelIds: undefined,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    };
}
/**
 * Repoint an existing slot at a re-resolved layout (its home, sandbox, and
 * environment), keeping the state that belongs to the account itself.
 * @param slot - slot to update in place.
 * @param layout - freshly resolved layout for the same account id.
 * @param platform - host platform, injectable for tests.
 * @returns true when the environment overlay changed, so the caller can restart
 * a running ACP front that would otherwise keep the old one.
 */
export function rebaseSlot(slot, layout, platform = process.platform) {
    const dirsChanged = slot.layout.geminiDir !== layout.geminiDir || slot.layout.homeDir !== layout.homeDir;
    slot.layout = layout;
    if (dirsChanged) {
        slot.preflight = undefined;
        slot.preflightBinarySig = undefined;
    }
    const nextEnv = accountEnv(layout, platform);
    const envChanged = JSON.stringify(slot.env) !== JSON.stringify(nextEnv);
    slot.env = nextEnv;
    return envChanged || dirsChanged;
}
/**
 * Whether upstream marked one model disabled on an account. Matches the exact
 * model id or an effort/variant suffix (`<base>-<variant>`) without cross-family
 * substring collisions (e.g. a disabled orchestrator never disables its base model).
 * @param slot - account slot.
 * @param model - model asked about.
 * @returns true when the account's own report disables the model.
 */
export function slotDisablesModel(slot, model) {
    return slot.disabledModels?.some((entry) => {
        const base = entry.replace(/-disabled$|_disabled$/i, '');
        return entry === model || (base.length > 0 && (base === model || model.startsWith(`${base}-`)));
    }) === true;
}
/**
 * Whether one account's own report rules out a model: upstream marked it
 * disabled, or the account announced a catalogue that lacks it.
 * @param slot - account slot.
 * @param model - model asked about.
 * @returns true when the account positively cannot serve the model.
 */
export function slotDeniesModel(slot, model) {
    if (slotDisablesModel(slot, model))
        return true;
    const listed = slot.availableModels;
    if (listed === undefined || listed.length === 0)
        return false;
    return !listed.some(entry => entry.id === model);
}
