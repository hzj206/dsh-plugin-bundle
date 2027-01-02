/**
 * Account slots: everything one configured account owns at runtime — its
 * sandbox layout, its environment overlay, its preflight facts, and its ACP
 * front. Pool, catalog, and host services stay with the runtime; only state and
 * rules that read the slot alone live here.
 * @module dsh-llm-antigravity-acp/slots
 */

import { accountEnv, type AccountLayout } from './accounts.ts'
import type { AcpProcess } from './acp-process.ts'
import type { CatalogModel } from './catalog.ts'
import type { SubscriptionTier } from './cloudcode.ts'
import type { Effort, EngineMode } from './config.ts'
import type { LoginChannel, PreflightResult } from './preflight.ts'

/** Everything owned by one account: its sandbox, its preflight facts, and its ACP front. */
export interface AccountSlot {
  layout: AccountLayout
  /** Environment overlay this account's processes inherit. */
  env: NodeJS.ProcessEnv
  preflight: PreflightResult | undefined
  preflightPromise: Promise<PreflightResult> | undefined
  /** File size + mtime signature of the binary at last preflight so `agy update` triggers re-check. */
  preflightBinarySig: string | undefined
  process: AcpProcess | undefined
  /** In-flight ACP front constructed during `startSlot`, tracked before `initialize` completes so cancellation stops it immediately. */
  startingProcess: AcpProcess | undefined
  starting: Promise<AcpProcess> | undefined
  /** Monotonic lifecycle generation bumped on every stop/removal to invalidate superseded in-flight starts. */
  generation: number
  /** Engine mode the running ACP front was started with, or undefined while idle. */
  engineMode: EngineMode | undefined
  /** Working directory the running ACP front process was spawned in, or undefined while idle. */
  frontCwd: string | undefined
  state: 'idle' | 'starting' | 'ready' | 'error'
  error: string | undefined
  /** When this account's ACP front last became ready, so warm fronts are not swept away. */
  readyAt: number
  /** Signed-in address read from this account's own credential store. */
  email: string | undefined
  /** Whether the stored credential carries a permanent `refresh_token`. */
  hasRefreshToken: boolean
  /** Login channel of the stored credential (`unified` for 2.40+ OAuth, `legacy` otherwise). */
  authChannel: LoginChannel | undefined
  /** True when both Unified and legacy credentials exist in this account's own storage. */
  dualChannel: boolean
  /** True when Google asked this account to complete browser verification (403 VALIDATION_REQUIRED). */
  verificationRequired: boolean
  /** Browser verification link returned by Cloud Code PA, when any. */
  verificationUrl: string | undefined
  /** Authoritative subscription tier from `loadCodeAssist`. */
  subscriptionTier: SubscriptionTier | undefined
  /** Human-readable plan name from `loadCodeAssist`. */
  subscriptionName: string | undefined
  /** Models actually entitled on this account's endpoint (`fetchAvailableModels` or ACP `session/new`). */
  availableModels: CatalogModel[] | undefined
  /** Model list reported directly by this account's `agy acp` `session/new` (includes CLI-side orchestrators). */
  acpModels: CatalogModel[] | undefined
  /** Per-model offered efforts discovered for this account. */
  effortsByModel: Record<string, Effort[]> | undefined
  /** Per-model context window ceiling discovered for this account. */
  maxTokensByModel: Record<string, number> | undefined
  /** Models explicitly marked disabled by upstream on this account. */
  disabledModels: string[] | undefined
  /** True when Argon shares the main Gemini quota pool on this account (Ultra, Enterprise, or shared-pool Pro). */
  argonSharedWithGemini: boolean | undefined
  /** Latest OAuth authentication error observed on this account (e.g. HTTP 401 token revoked), cleared on next OK read. */
  authError: string | undefined
  /** Cloud Code companion project id discovered from `loadCodeAssist`, used for direct warmup pings. */
  projectId: string | undefined
  /** Whether the consumer track header succeeded for this account. */
  consumerTrack: boolean | undefined
  /** Raw active upstream model ids discovered from `fetchAvailableModels` (for warmup model picking). */
  rawModelIds: string[] | undefined
  /** Tokens reported for this account since the provider process started. */
  usage: { inputTokens: number; outputTokens: number; totalTokens: number }
}

/**
 * A fresh, idle slot for one account: its layout, its environment, and empty
 * process/preflight/entitlement state.
 * @param layout - account layout the slot serves.
 * @returns the new slot.
 */
export function newSlot(layout: AccountLayout, platform: NodeJS.Platform = process.platform): AccountSlot {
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
  }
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
export function rebaseSlot(slot: AccountSlot, layout: AccountLayout, platform: NodeJS.Platform = process.platform): boolean {
  const dirsChanged = slot.layout.geminiDir !== layout.geminiDir || slot.layout.homeDir !== layout.homeDir
  slot.layout = layout
  if (dirsChanged) {
    slot.preflight = undefined
    slot.preflightBinarySig = undefined
  }
  const nextEnv = accountEnv(layout, platform)
  const envChanged = JSON.stringify(slot.env) !== JSON.stringify(nextEnv)
  slot.env = nextEnv
  return envChanged || dirsChanged
}

/**
 * Whether upstream marked one model disabled on an account. Matches the exact
 * model id or an effort/variant suffix (`<base>-<variant>`) without cross-family
 * substring collisions (e.g. a disabled orchestrator never disables its base model).
 * @param slot - account slot.
 * @param model - model asked about.
 * @returns true when the account's own report disables the model.
 */
export function slotDisablesModel(slot: AccountSlot, model: string): boolean {
  return slot.disabledModels?.some((entry) => {
    const base = entry.replace(/-disabled$|_disabled$/i, '')
    return entry === model || (base.length > 0 && (base === model || model.startsWith(`${base}-`)))
  }) === true
}

/**
 * Whether one account's own report rules out a model: upstream marked it
 * disabled, or the account announced a catalogue that lacks it.
 * @param slot - account slot.
 * @param model - model asked about.
 * @returns true when the account positively cannot serve the model.
 */
export function slotDeniesModel(slot: AccountSlot, model: string): boolean {
  if (slotDisablesModel(slot, model)) return true
  const listed = slot.availableModels
  if (listed === undefined || listed.length === 0) return false
  return !listed.some(entry => entry.id === model)
}
