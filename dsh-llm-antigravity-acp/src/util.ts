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
  private readonly waiters: Array<() => void> = []

  constructor(private readonly maxConcurrency: number) {}

  async acquire(): Promise<() => void> {
    if (this.active >= this.maxConcurrency) {
      await new Promise<void>(resolve => { this.waiters.push(resolve) })
    }
    this.active += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.active = Math.max(0, this.active - 1)
      const next = this.waiters.shift()
      next?.()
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
    .replace(/("(?:access_token|refresh_token|id_token|client_secret|token|oauth_token)"\s*:\s*")[^"]+(")/gi, '$1[REDACTED]$2')
    .replace(/\b(ya29\.[A-Za-z0-9._-]{12,}|1\/\/[A-Za-z0-9._-]{12,})\b/g, '[REDACTED]')
    .replace(/(go-keyring-base64:)[A-Za-z0-9+/=]{12,}/gi, '$1[REDACTED]')
    .replace(/([?&](?:code|access_token|refresh_token|client_secret|code_challenge)=)[^&\s"'<>]+/gi, '$1[REDACTED]')
}
