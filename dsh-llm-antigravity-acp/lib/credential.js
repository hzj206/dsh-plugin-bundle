/**
 * Shared storage layer for an account's Antigravity login blob: the one place
 * that knows how `agy` stores credentials (`go-keyring-base64:`-prefixed
 * base64 JSON in the OS keychain, Windows Credential Manager, and plain JSON in
 * `antigravity-oauth-token` / 2.40+ `antigravity-oauth-token-unified`).
 *
 * Both the account pool (which only needs the email & channel) and the Cloud
 * Code client (which needs the whole OAuth credential) decode the same blobs,
 * so keychain unlock, WinCred routing, dual-channel resolution, and file
 * fallbacks live here only. This module deliberately imports nothing from
 * `accounts.ts` or `cloudcode.ts` so both can depend on it without a cycle.
 * @module dsh-llm-antigravity-acp/credential
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DESKTOP_UNIFIED_MARKER, hasFileSession, LEGACY_TOKEN_FILE, loginFiles, setUnifiedMarker, UNIFIED_MARKER_FILE, UNIFIED_TOKEN_FILE, } from './credential-files.js';
import { parseOAuthBlob, readWindowsCredential, updateTokenJsonAfterRefresh, WINCRED_TARGET, WINCRED_UNIFIED_TARGET, } from './wincred.js';
/** Prefix `agy` writes in front of the base64 JSON blob stored by `go-keyring`. */
export const GO_KEYRING_BASE64_PREFIX = 'go-keyring-base64:';
/** OAuth token filename for one login channel. */
export function credentialFileName(channel = 'legacy') {
    return channel === 'unified' ? UNIFIED_TOKEN_FILE : LEGACY_TOKEN_FILE;
}
/** Path of one account's permanent OAuth token file under its ACP app-data directory. */
export function credentialFilePath(appDir, channel = 'legacy') {
    return join(appDir, credentialFileName(channel));
}
/** Secondary CLI token path inside a non-system account's isolated home (`<homeDir>/.gemini/antigravity-cli`). */
export function cliHomeCredentialDir(homeDir) {
    return join(homeDir, '.gemini', 'antigravity-cli');
}
/** Whether a raw stored credential blob explicitly carries `"unified": true`. */
export function blobUnified(raw) {
    const jsonText = decodeStoredCredential(raw);
    if (jsonText === undefined)
        return false;
    try {
        const parsed = JSON.parse(jsonText);
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
            && parsed.unified === true;
    }
    catch {
        return false;
    }
}
/**
 * Atomically write a normalized OAuth credential JSON file to `<appDir>/antigravity-oauth-token`
 * (or `antigravity-oauth-token-unified` + session marker for 2.40+ Unified credentials).
 * Keeps a `.bak` copy of the prior file when requested so an unexpected crash never loses a refresh token.
 * @param appDir - account app-data directory.
 * @param rawJson - validated OAuth credential JSON string.
 * @param keepBackup - copy existing file to `.bak` before replacing (default true).
 * @param channel - optional explicit login channel; inferred from `rawJson` when omitted.
 */
export function writeStoredCredentialFile(appDir, rawJson, keepBackup = true, channel) {
    const effectiveChannel = channel ?? (blobUnified(rawJson) ? 'unified' : 'legacy');
    const file = credentialFilePath(appDir, effectiveChannel);
    mkdirSync(appDir, { recursive: true, mode: 0o700 });
    if (keepBackup) {
        try {
            const srcStat = lstatSync(file, { throwIfNoEntry: false });
            if (srcStat?.isFile() === true) {
                const bak = `${file}.bak`;
                const bakStat = lstatSync(bak, { throwIfNoEntry: false });
                if (bakStat === undefined || bakStat.isFile()) {
                    const bakTmp = `${bak}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
                    try {
                        writeFileSync(bakTmp, readFileSync(file), { mode: 0o600 });
                        try {
                            chmodSync(bakTmp, 0o600);
                        }
                        catch { /* Windows ignores POSIX chmod */ }
                        renameSync(bakTmp, bak);
                    }
                    catch {
                        try {
                            unlinkSync(bakTmp);
                        }
                        catch { /* best-effort temp cleanup */ }
                    }
                }
            }
        }
        catch {
            // Best-effort backup.
        }
    }
    const tmp = `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
    try {
        writeFileSync(tmp, rawJson, { encoding: 'utf8', mode: 0o600 });
        try {
            chmodSync(tmp, 0o600);
        }
        catch { /* Windows ignores POSIX chmod */ }
        renameSync(tmp, file);
    }
    catch (error) {
        try {
            unlinkSync(tmp);
        }
        catch { /* best-effort temp cleanup */ }
        throw error;
    }
    if (effectiveChannel === 'unified') {
        try {
            setUnifiedMarker(appDir, true);
        }
        catch { /* best-effort marker sync */ }
    }
    else if (channel === 'legacy') {
        try {
            setUnifiedMarker(appDir, false);
        }
        catch { /* best-effort marker clear */ }
    }
}
/**
 * Write one slot's permanent OAuth credential file, and for non-system isolated
 * slots also mirror it into `<homeDir>/.gemini/antigravity-cli/` so both
 * `agy acp --gemini-dir ... --app-data-dir agy` and `agy -p` / `agy models` /
 * `agy usage` resolve the exact same isolated credential.
 * @param layout - account credential layout.
 * @param rawJson - validated OAuth credential JSON string.
 * @param keepBackup - copy existing file to `.bak` before replacing (default true).
 * @param channel - optional explicit login channel; inferred from `rawJson` when omitted.
 */
export function writeSlotCredentialFile(layout, rawJson, keepBackup = true, channel) {
    writeStoredCredentialFile(layout.appDir, rawJson, keepBackup, channel);
    if (!layout.system) {
        try {
            writeStoredCredentialFile(cliHomeCredentialDir(layout.homeDir), rawJson, false, channel);
        }
        catch {
            // Best-effort mirror for CLI subcommands (`agy -p`, `agy models`, `agy usage`).
        }
    }
}
/**
 * Inspect local OAuth token files for one slot without touching OS keychains or
 * spawning any subprocess. Follows the slot's active channel (`unified` vs `legacy`).
 * @param layout - account credential layout.
 * @returns latest valid token metadata, or `undefined` when no valid local token file exists.
 */
export function latestSlotTokenState(layout) {
    const resolved = loginFiles(layout.appDir, layout.homeDir, layout.env);
    const activeChannel = resolved.unified ? 'unified' : 'legacy';
    const candidateFiles = [];
    const add = (path, channel) => {
        if (!candidateFiles.some(item => item.path === path))
            candidateFiles.push({ path, channel });
    };
    add(credentialFilePath(layout.appDir, activeChannel), activeChannel);
    add(credentialFilePath(cliHomeCredentialDir(layout.homeDir), activeChannel), activeChannel);
    // Fallback to the opposite channel only when no active-channel token exists.
    const otherChannel = activeChannel === 'unified' ? 'legacy' : 'unified';
    const scan = (list) => {
        let best;
        for (const entry of list) {
            try {
                const st = statSync(entry.path);
                if (st.size <= 0)
                    continue;
                const raw = readFileSync(entry.path, 'utf8');
                const parsed = parseOAuthBlob(raw);
                if (parsed === undefined)
                    continue;
                const channel = entry.channel === 'unified' || parsed.unified === true ? 'unified' : 'legacy';
                const candidate = {
                    hasRefreshToken: parsed.hasRefreshToken,
                    mtimeMs: st.mtimeMs,
                    ...(parsed.expiryMs !== undefined && Number.isFinite(parsed.expiryMs) ? { expiryMs: parsed.expiryMs } : {}),
                    ...(parsed.email !== undefined ? { email: parsed.email } : {}),
                    channel,
                };
                if (best === undefined || candidate.mtimeMs > best.mtimeMs)
                    best = candidate;
            }
            catch {
                // Missing or unreadable candidate file.
            }
        }
        return best;
    };
    const primary = scan(candidateFiles);
    if (primary !== undefined)
        return primary;
    if (resolved.signedOut)
        return undefined;
    const fallbackFiles = [];
    const appOther = credentialFilePath(layout.appDir, otherChannel);
    const cliOther = credentialFilePath(cliHomeCredentialDir(layout.homeDir), otherChannel);
    fallbackFiles.push({ path: appOther, channel: otherChannel });
    if (cliOther !== appOther)
        fallbackFiles.push({ path: cliOther, channel: otherChannel });
    return scan(fallbackFiles);
}
/**
 * Whether one slot holds a validated local OAuth `refresh_token` file on disk.
 * @param layout - account credential layout.
 * @returns true when a permanent `refresh_token` is present locally.
 */
export function slotHasLocalRefreshToken(layout) {
    return latestSlotTokenState(layout)?.hasRefreshToken === true;
}
/**
 * Ensure the two token locations (`<appDir>/<active-token>` used by `agy acp`
 * and `<homeDir>/.gemini/antigravity-cli/<active-token>` used by `agy -p` /
 * `agy models` / `agy usage`) hold the newer validated credential blob. Refuses
 * to overwrite a valid credential with a malformed blob, a blob missing
 * `refresh_token`, or a blob belonging to a different email address.
 * @param layout - account credential layout.
 * @returns true when a mirror copy was updated.
 */
export function syncSlotCredentialMirror(layout) {
    if (layout.system)
        return false;
    const resolved = loginFiles(layout.appDir, layout.homeDir, layout.env);
    const activeChannel = resolved.unified ? 'unified' : 'legacy';
    const appDir = layout.appDir;
    const cliDir = cliHomeCredentialDir(layout.homeDir);
    const appFile = credentialFilePath(appDir, activeChannel);
    const cliFile = credentialFilePath(cliDir, activeChannel);
    if (appFile === cliFile)
        return false;
    const statSafe = (file) => {
        try {
            const st = statSync(file);
            return st.size > 0 ? { mtimeMs: st.mtimeMs, size: st.size } : undefined;
        }
        catch {
            return undefined;
        }
    };
    const appStat = statSafe(appFile);
    const cliStat = statSafe(cliFile);
    if (appStat === undefined && cliStat === undefined)
        return false;
    if (appStat !== undefined && cliStat !== undefined && Math.abs(appStat.mtimeMs - cliStat.mtimeMs) < 500) {
        return false;
    }
    const srcIsApp = appStat !== undefined && (cliStat === undefined || appStat.mtimeMs > cliStat.mtimeMs);
    const srcFile = srcIsApp ? appFile : cliFile;
    const dstDir = srcIsApp ? cliDir : appDir;
    const dstFile = srcIsApp ? cliFile : appFile;
    try {
        const srcRaw = readFileSync(srcFile, 'utf8');
        const parsedSrc = parseOAuthBlob(srcRaw);
        if (parsedSrc === undefined || !parsedSrc.hasRefreshToken)
            return false;
        if (existsSync(dstFile)) {
            const dstRaw = readFileSync(dstFile, 'utf8');
            if (dstRaw === parsedSrc.rawJson || dstRaw === srcRaw)
                return false;
            const parsedDst = parseOAuthBlob(dstRaw);
            if (parsedDst?.email !== undefined
                && parsedSrc.email !== undefined
                && parsedDst.email.toLowerCase() !== parsedSrc.email.toLowerCase()) {
                return false;
            }
        }
        writeStoredCredentialFile(dstDir, parsedSrc.rawJson, false, activeChannel);
        return true;
    }
    catch {
        return false;
    }
}
/**
 * Read one account's local OAuth token file directly without touching OS keychains.
 * When `channel` is omitted, prefers the unified file if the unified session
 * marker is present, falling back to the other channel if absent.
 * @param appDir - account app-data directory.
 * @param channel - optional explicit login channel.
 * @returns raw file text, or undefined when absent or unreadable.
 */
export function readStoredCredentialFileRaw(appDir, channel) {
    const order = channel !== undefined
        ? [channel]
        : (existsSync(join(appDir, UNIFIED_MARKER_FILE)) ? ['unified', 'legacy'] : ['legacy', 'unified']);
    for (const ch of order) {
        const file = credentialFilePath(appDir, ch);
        if (!existsSync(file))
            continue;
        try {
            const text = readFileSync(file, 'utf8');
            if (text.trim().length > 0)
                return text;
        }
        catch {
            // Try next channel candidate.
        }
    }
    return undefined;
}
/**
 * Persist a freshly refreshed OAuth access token back into the slot's active
 * token file (`antigravity-oauth-token` or `antigravity-oauth-token-unified`),
 * keeping the account's permanent `refresh_token` and all metadata intact.
 * @param appDir - account app-data directory.
 * @param refreshed - new access token fields returned by Google OAuth.
 * @param mirrorLayout - optional slot layout; when non-system, also mirrors the CLI home copy.
 * @param channel - optional explicit login channel.
 * @returns true when the file was updated.
 */
export function persistRefreshedCredentialFile(appDir, refreshed, mirrorLayout, channel) {
    const activeChannel = channel
        ?? (mirrorLayout !== undefined
            ? (loginFiles(mirrorLayout.appDir, mirrorLayout.homeDir, mirrorLayout.env).unified ? 'unified' : undefined)
            : undefined);
    const existing = readStoredCredentialFileRaw(appDir, activeChannel)
        ?? (activeChannel !== undefined ? readStoredCredentialFileRaw(appDir) : undefined);
    if (existing === undefined)
        return false;
    const updated = updateTokenJsonAfterRefresh(existing, refreshed);
    if (updated === undefined)
        return false;
    const resolvedChannel = activeChannel
        ?? (existsSync(join(appDir, UNIFIED_MARKER_FILE)) || blobUnified(existing) ? 'unified' : 'legacy');
    try {
        if (mirrorLayout !== undefined)
            writeSlotCredentialFile(mirrorLayout, updated, false, resolvedChannel);
        else
            writeStoredCredentialFile(appDir, updated, false, resolvedChannel);
        return true;
    }
    catch {
        return false;
    }
}
/**
 * Unwrap one stored credential blob into its JSON text.
 * Supports `go-keyring-base64:<base64>` (written by `agy` via `go-keyring` on
 * macOS Keychain) and plain JSON token files; JWT payloads stay to the caller.
 * @param raw - token payload from the keychain or oauth-token file.
 * @returns the JSON text, or undefined when the blob is empty or undecodable.
 */
export function decodeStoredCredential(raw) {
    const trimmed = raw.trim();
    if (trimmed.length === 0)
        return undefined;
    if (!trimmed.startsWith(GO_KEYRING_BASE64_PREFIX))
        return trimmed;
    try {
        return Buffer.from(trimmed.slice(GO_KEYRING_BASE64_PREFIX.length).trim(), 'base64').toString('utf8');
    }
    catch {
        return undefined;
    }
}
/**
 * Unlock the empty-password login keychain of a sandboxed account. macOS
 * resolves the default keychain from `$HOME/Library/Keychains`, so a non-system
 * account has to be unlocked before any `security find-generic-password` lookup
 * scoped to that home can succeed. Missing keychain files and failed unlocks are
 * both ignored: the caller falls back to the token file.
 * @param layout - account layout (or any object carrying `homeDir`).
 * @param run - helper command runner.
 */
export async function unlockAccountKeychain(layout, run) {
    const kcPath = join(layout.homeDir, 'Library', 'Keychains', 'login.keychain-db');
    if (!existsSync(kcPath))
        return;
    await run(['security', 'unlock-keychain', '-p', '', kcPath], 5_000, { HOME: layout.homeDir }).catch(() => undefined);
}
/**
 * Read one account's stored credential together with its channel (`unified` or
 * `legacy`) and backing storage: the sandboxed keychain / Windows Credential
 * Manager first, the active token file second.
 * @param layout - account layout (or any object carrying these fields).
 * @param run - helper command runner.
 * @param platform - host platform, injectable for tests.
 * @param accept - predicate deciding whether a raw blob is usable.
 * @param options - Windows WinCred routing flags.
 * @returns the credential read result, or undefined when the account is not signed in.
 */
export async function readStoredCredential(layout, run, platform = process.platform, accept = () => true, options = {}) {
    const files = loginFiles(layout.appDir, layout.homeDir, layout.env);
    const channelOf = (raw, hintUnified = files.unified) => (hintUnified || blobUnified(raw) ? 'unified' : 'legacy');
    const keychainEligible = platform === 'darwin' && !files.forced && (!files.unified || files.desktop);
    if (keychainEligible) {
        if (!layout.system)
            await unlockAccountKeychain(layout, run);
        const primaryAccount = files.desktop ? 'antigravity-unified' : 'antigravity';
        const argv = ['security', 'find-generic-password', '-s', 'gemini', '-a', primaryAccount, '-w'];
        const stored = layout.system ? await run(argv, 10_000) : await run(argv, 10_000, { HOME: layout.homeDir });
        if (stored.code === 0 && stored.stdout.trim().length > 0 && accept(stored.stdout)) {
            return {
                raw: stored.stdout,
                channel: channelOf(stored.stdout, files.desktop || files.unified),
                desktop: files.desktop,
                forced: files.forced,
                storage: 'keychain',
            };
        }
    }
    if (platform === 'win32') {
        const useWinCred = options.useWindowsCredentialManager ?? layout.system;
        // Only a file-backed CLI Unified session (in `.gemini/antigravity-cli`) or
        // explicit `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` disables WinCred on the
        // machine slot; our own `<appDir>` mirror marker must never disable WinCred.
        const winCredEligible = useWinCred && !files.forced && !hasFileSession(layout.homeDir, layout.env);
        if (winCredEligible) {
            const targets = files.unified
                ? [{ target: WINCRED_UNIFIED_TARGET, unified: true }, { target: WINCRED_TARGET, unified: false }]
                : (files.enabled
                    ? [{ target: WINCRED_TARGET, unified: false }, { target: WINCRED_UNIFIED_TARGET, unified: true }]
                    : [{ target: WINCRED_TARGET, unified: false }]);
            for (const entry of targets) {
                const winRaw = await readWindowsCredential(run, entry.target).catch(() => undefined);
                if (winRaw === undefined || !accept(winRaw))
                    continue;
                const resolvedChannel = channelOf(winRaw, entry.unified || files.unified);
                // Mirror the fresh WinCred blob into the slot's local file only when
                // it matches the slot's existing email (or the slot has no file yet),
                // so an external WinCred login never clobbers another saved account's file.
                if (options.syncFileOnWinCredRead !== false) {
                    const parsedWin = parseOAuthBlob(winRaw);
                    if (parsedWin !== undefined && parsedWin.hasRefreshToken) {
                        const existingRaw = readStoredCredentialFileRaw(layout.appDir, resolvedChannel)
                            ?? readStoredCredentialFileRaw(layout.appDir);
                        const existingEmail = existingRaw !== undefined ? parseOAuthBlob(existingRaw)?.email?.toLowerCase() : undefined;
                        const winEmail = parsedWin.email?.toLowerCase();
                        if (existingEmail === undefined || (winEmail !== undefined && existingEmail === winEmail)) {
                            try {
                                writeStoredCredentialFile(layout.appDir, parsedWin.rawJson, false, resolvedChannel);
                            }
                            catch {
                                // Best-effort mirror.
                            }
                        }
                    }
                }
                return {
                    raw: winRaw,
                    channel: resolvedChannel,
                    desktop: files.desktop,
                    forced: files.forced,
                    storage: 'wincred',
                };
            }
        }
    }
    if (files.signedOut)
        return undefined;
    const activeChannel = files.unified ? 'unified' : 'legacy';
    const appPath = credentialFilePath(layout.appDir, activeChannel);
    const orderedPaths = [];
    const pushPath = (p) => {
        if (p !== undefined && !orderedPaths.includes(p))
            orderedPaths.push(p);
    };
    if (layout.system && keychainEligible) {
        pushPath(files.app?.path);
    }
    else {
        pushPath(files.newest?.path);
        pushPath(files.app?.path);
        if (!layout.system)
            pushPath(files.cli?.path);
    }
    for (const candidatePath of orderedPaths) {
        try {
            const raw = readFileSync(candidatePath, 'utf8');
            if (raw.trim().length === 0 || !accept(raw))
                continue;
            const resolvedChannel = channelOf(raw, files.unified);
            if (!layout.system && candidatePath !== appPath) {
                try {
                    const parsedIncoming = parseOAuthBlob(raw);
                    if (parsedIncoming !== undefined && parsedIncoming.hasRefreshToken) {
                        const existingRaw = readStoredCredentialFileRaw(layout.appDir, resolvedChannel)
                            ?? readStoredCredentialFileRaw(layout.appDir);
                        const existingEmail = existingRaw !== undefined ? parseOAuthBlob(existingRaw)?.email?.toLowerCase() : undefined;
                        const incomingEmail = parsedIncoming.email?.toLowerCase();
                        if (existingEmail === undefined || (incomingEmail !== undefined && existingEmail === incomingEmail)) {
                            writeStoredCredentialFile(layout.appDir, parsedIncoming.rawJson, true, resolvedChannel);
                        }
                    }
                }
                catch {
                    // Best-effort sync from isolated CLI home into ACP appDir.
                }
            }
            return {
                raw,
                channel: resolvedChannel,
                desktop: files.desktop,
                forced: files.forced,
                storage: 'file',
            };
        }
        catch {
            // Try next candidate.
        }
    }
    return undefined;
}
/**
 * Read one account's raw stored credential: the sandboxed keychain / WinCred
 * first, the active token file second.
 * @param layout - account layout (or any object carrying these fields).
 * @param run - helper command runner.
 * @param platform - host platform, injectable for tests.
 * @param accept - predicate deciding whether a raw blob is usable.
 * @param options - Windows WinCred routing flags.
 * @returns the raw blob, or undefined when the account is not signed in.
 */
export async function readStoredCredentialRaw(layout, run, platform = process.platform, accept = () => true, options = {}) {
    return (await readStoredCredential(layout, run, platform, accept, options))?.raw;
}
function hasTokenFile(dir, name) {
    try {
        const stat = lstatSync(join(dir, name));
        return stat.isFile() && stat.size > 0;
    }
    catch {
        return false;
    }
}
/**
 * Whether an account holds BOTH a Unified (2.40+) and a legacy credential in
 * its own storage (token files in its sandbox, macOS keychain, or Windows
 * Credential Manager when eligible). Never throws; unreadable stores return false.
 */
export async function hasDualChannelCredentials(layout, run, platform = process.platform, known, options = {}) {
    try {
        const files = loginFiles(layout.appDir, layout.homeDir, layout.env);
        const base = join(layout.homeDir, '.gemini');
        const dirs = [layout.appDir, join(base, 'antigravity-cli'), join(base, 'antigravity')];
        let unified = known?.channel === 'unified' || dirs.some(dir => hasTokenFile(dir, UNIFIED_TOKEN_FILE));
        let legacy = known?.channel === 'legacy' || dirs.some(dir => hasTokenFile(dir, LEGACY_TOKEN_FILE));
        if (unified && legacy)
            return true;
        const hasDesktopUnifiedMarker = files.desktop || existsSync(join(base, DESKTOP_UNIFIED_MARKER));
        const shouldProbeUnifiedStore = !unified && hasDesktopUnifiedMarker;
        const shouldProbeLegacyStore = !legacy && unified;
        if (platform === 'darwin' && !files.forced && (shouldProbeUnifiedStore || shouldProbeLegacyStore)) {
            if (!layout.system && known?.storage !== 'keychain')
                await unlockAccountKeychain(layout, run);
            const probe = async (account) => {
                const argv = ['security', 'find-generic-password', '-s', 'gemini', '-a', account, '-w'];
                const stored = layout.system ? await run(argv, 10_000) : await run(argv, 10_000, { HOME: layout.homeDir });
                return stored.code === 0 && stored.stdout.trim().length > 0;
            };
            if (shouldProbeUnifiedStore)
                unified = await probe('antigravity-unified').catch(() => false);
            if (shouldProbeLegacyStore)
                legacy = await probe('antigravity').catch(() => false);
            if (unified && legacy)
                return true;
        }
        if (platform === 'win32' && !files.forced && (options.useWindowsCredentialManager ?? layout.system) && (shouldProbeUnifiedStore || shouldProbeLegacyStore)) {
            if (shouldProbeUnifiedStore)
                unified = (await readWindowsCredential(run, WINCRED_UNIFIED_TARGET).catch(() => undefined)) !== undefined;
            if (shouldProbeLegacyStore)
                legacy = (await readWindowsCredential(run, WINCRED_TARGET).catch(() => undefined)) !== undefined;
            if (unified && legacy)
                return true;
        }
        return false;
    }
    catch {
        return false;
    }
}
