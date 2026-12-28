/**
 * Small async primitives shared by the adapter: deferred values, an
 * unbounded event queue with abortable waits, and a keyed mutex.
 * @module dsh-llm-antigravity-acp/util
 */

import { createHash } from 'node:crypto'

/** A promise with externally exposed settlement. */
export interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: Error): void
  settled: boolean
}

/**
 * Create a deferred value.
 * @returns the deferred handle.
 */
export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  // A rejection nobody awaits is expected when a parked call is abandoned.
  promise.catch(() => undefined)
  const handle: Deferred<T> = {
    promise,
    settled: false,
    resolve: (value) => { if (!handle.settled) { handle.settled = true; resolve(value) } },
    reject: (error) => { if (!handle.settled) { handle.settled = true; reject(error) } },
  }
  return handle
}

/** Unbounded FIFO with one consumer that can wait with a deadline or abort signal. */
export class AsyncQueue<T> {
  private readonly items: T[] = []
  private waiter: (() => void) | undefined

  /**
   * Append one item.
   * @param item - the queued value.
   */
  push(item: T): void {
    this.items.push(item)
    const waiter = this.waiter
    this.waiter = undefined
    waiter?.()
  }

  /** Number of queued items. */
  get size(): number {
    return this.items.length
  }

  /**
   * Inspect the head without removing it.
   * @returns the head item.
   */
  peek(): T | undefined {
    return this.items[0]
  }

  /**
   * Remove the head item.
   * @returns the head item.
   */
  shift(): T | undefined {
    return this.items.shift()
  }

  /**
   * Wait until an item is available.
   * @param signal - aborts the wait.
   * @param timeoutMs - resolve false after this delay.
   * @returns whether an item is available.
   */
  async wait(signal?: AbortSignal, timeoutMs?: number): Promise<boolean> {
    if (this.items.length > 0) return true
    if (signal?.aborted === true) return false
    return new Promise<boolean>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (value: boolean): void => {
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (this.waiter === wake) this.waiter = undefined
        resolve(value)
      }
      const wake = (): void => finish(true)
      const onAbort = (): void => finish(false)
      this.waiter = wake
      signal?.addEventListener('abort', onAbort, { once: true })
      if (timeoutMs !== undefined) timer = setTimeout(() => finish(this.items.length > 0), timeoutMs)
    })
  }
}

/** Serializes async sections per key. */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>()

  /**
   * Acquire the lock for one key.
   * @param key - lock key.
   * @returns the release function.
   */
  async acquire(key: string): Promise<() => void> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>(resolve => { release = resolve })
    const tail = previous.then(() => current)
    this.tails.set(key, tail)
    await previous
    return () => {
      release()
      if (this.tails.get(key) === tail) this.tails.delete(key)
    }
  }

  /**
   * Synchronously acquire the lock for one key if it is currently uncontended.
   * @param key - lock key.
   * @returns the release function, or undefined when the key is already held.
   */
  tryAcquire(key: string): (() => void) | undefined {
    if (this.tails.has(key)) return undefined
    let release!: () => void
    const current = new Promise<void>(resolve => { release = resolve })
    this.tails.set(key, current)
    return () => {
      release()
      if (this.tails.get(key) === current) this.tails.delete(key)
    }
  }

  /**
   * Whether any currently held lock key begins with `prefix`.
   * @param prefix - key prefix to match.
   * @returns true when at least one matching key is locked.
   */
  hasLockedPrefix(prefix: string): boolean {
    for (const key of this.tails.keys()) {
      if (key.startsWith(prefix)) return true
    }
    return false
  }
}

/**
 * Stable short digest of a JSON-serializable value.
 * @param value - hashed value.
 * @returns hex digest prefix.
 */
export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24)
}

/**
 * Sleep for a duration.
 * @param ms - delay.
 * @returns a promise resolved after the delay.
 */
export function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Simple FIFO concurrency limiter used to avoid spawning bursts of parallel CLI
 * processes from a single host.
 */
export class Semaphore {
  private active = 0
  private readonly maxConcurrency: number
  private readonly waiters: Array<() => void> = []

  constructor(maxConcurrency: number) {
    this.maxConcurrency = Math.max(1, Math.floor(Number.isFinite(maxConcurrency) ? maxConcurrency : 1))
  }

  async acquire(): Promise<() => void> {
    if (this.active < this.maxConcurrency) {
      this.active += 1
    } else {
      await new Promise<void>(resolve => { this.waiters.push(resolve) })
    }
    let released = false
    return () => {
      if (released) return
      released = true
      const next = this.waiters.shift()
      if (next !== undefined) {
        // Transfer the permit directly to the next FIFO waiter so concurrent
        // newcomers cannot jump ahead of it and overshoot `maxConcurrency`.
        next()
      } else {
        this.active = Math.max(0, this.active - 1)
      }
    }
  }
}

/**
 * Overlay that prevents `agy` from spontaneously launching the system browser
 * (e.g. `rundll32 url.dll,FileProtocolHandler` on Windows) or spawning detached
 * `--bg-updater` child processes during non-interactive invocations.
 * @param env - existing environment overlay.
 * @returns a new environment object with non-interactive guards applied.
 */
export function nonInteractiveCliEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = env !== undefined ? { ...env } : {}
  if (out.SSH_CONNECTION === undefined) out.SSH_CONNECTION = '127.0.0.1 1 127.0.0.1 22'
  if (out.SSH_CLIENT === undefined) out.SSH_CLIENT = '127.0.0.1 1 22'
  if (out.SSH_TTY === undefined) out.SSH_TTY = '/dev/null'
  if (out.AGY_CLI_DISABLE_AUTO_UPDATE === undefined) out.AGY_CLI_DISABLE_AUTO_UPDATE = '1'
  return out
}

/**
 * Detect when `agy` prints an interactive browser OAuth sign-in prompt and is
 * about to block waiting for manual browser login.
 * @param text - stderr or stdout chunk/buffer.
 * @returns true when an interactive OAuth sign-in prompt is present.
 */
export function isInteractiveAuthPrompt(text: string): boolean {
  return /Authentication required\.\s*Please visit the URL to log in|Please visit the URL to log in:|Opening browser to authenticate|Open this link in a browser to log in with Google/i.test(text)
}

/** Diagnostic verdict of why `agy -p` fell through to interactive OAuth login. */
export type CliAuthPromptCause = 'transient_network' | 'invalid_grant' | 'unknown'

/**
 * Inspect `agy`'s own `cli.log` tail after `agy -p` falls through to interactive
 * OAuth login. `agy`'s `keyringAuth` has a hard-coded 10s timeout with zero
 * retries and falls through to interactive OAuth on ANY network/TLS/EOF error
 * during 1-hour `access_token` refresh, printing the exact same stderr prompt
 * as a genuinely revoked `refresh_token`.
 * @param logText - tail contents of `cli.log`.
 * @returns `'invalid_grant'` for a confirmed revoked/expired refresh token,
 * `'transient_network'` for a network/timeout hiccup, or `'unknown'`.
 */
export function classifyCliAuthPromptFromLog(logText: string): CliAuthPromptCause {
  if (logText.length === 0) return 'unknown'
  if (/invalid_grant|unauthorized_client|invalid_client|saved token invalid|token has been expired or revoked|refresh token is not set|no refresh token available/i.test(logText)) {
    return 'invalid_grant'
  }
  if (/keyringAuth:\s*timed out after|token refresh failed due to network error|token validation failed due to network error|context deadline exceeded|tls handshake timeout|oauth2\.googleapis\.com\/token":\s*(?:eof|unexpected eof)|connection reset|connection refused|i\/o timeout|no such host|proxyconnect|network is unreachable/i.test(logText)) {
    return 'transient_network'
  }
  return 'unknown'
}

/**
 * Whether an error string represents a genuine, permanent OAuth credential
 * failure (revoked/missing login) rather than a transient network/proxy timeout
 * while refreshing a 1-hour access token.
 * @param text - diagnostic error string.
 * @returns true only for permanent auth failures.
 */
export function isPermanentAuthErrorText(text: string): boolean {
  if (text.length === 0) return false
  if (/timed out|timeout|deadline exceeded|network error|tls handshake|econnreset|econnrefused|proxyconnect|\beof\b|网络波动|网络超时|凭据未失效|稍后自动重试/i.test(text)) {
    return false
  }
  return /HTTP 401|\b401\b|invalid_grant|unauthorized_client|invalid_client|GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT|UNSUPPORTED_CLIENT|token has been expired or revoked|saved token invalid|revoked|unauthorized|authentication required|not logged in|please sign in|expired|凭据已失效/i.test(text)
}

/**
 * Scrub OAuth tokens, authorization codes, and keyring payloads before an error
 * string or stderr tail is surfaced to logs or RPC responses.
 * @param text - raw diagnostic string.
 * @returns redacted text.
 */
export function redactSecrets(text: string): string {
  if (text.length === 0) return text
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(/(\b(?:https?|socks5h?):\/\/)([^/\s:@"'<>]+):([^@\s"'<>]+)@/gi, '$1$2:[REDACTED]@')
    .replace(/(\\"|")((?:access_token|refresh_token|id_token|client_secret|oauth_token|token|accessToken|refreshToken|idToken|clientSecret|oauthToken|code_verifier))(\\"|")(\s*:\s*)(\\"|")[^"\\]+(\\"|")/gi, '$1$2$3$4$5[REDACTED]$6')
    .replace(/\b(ya29\.[A-Za-z0-9._-]{12,}|1\/\/[A-Za-z0-9._-]{12,})\b/g, '[REDACTED]')
    .replace(/(go-keyring-base64:)[A-Za-z0-9+/=]{12,}/gi, '$1[REDACTED]')
    .replace(/([?&](?:code|access_token|refresh_token|client_secret|code_challenge|code_verifier)=)[^&\s"'<>]+/gi, '$1[REDACTED]')
}
