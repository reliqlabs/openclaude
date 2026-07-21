import { Database } from "bun:sqlite"
import { chmod } from "node:fs/promises"
import { join } from "node:path"
import { ensurePrivateDir, workerDir } from "./paths.js"

const localTails = new Map<string, Promise<void>>()

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError")
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal)
}

async function waitForPromise<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise
  throwIfAborted(signal)
  return new Promise<T>((resolve, reject) => {
    const aborted = () => reject(abortReason(signal))
    signal.addEventListener("abort", aborted, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", aborted)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", aborted)
        reject(error)
      },
    )
  })
}

async function abortableSleep(
  milliseconds: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  await waitForPromise(Bun.sleep(milliseconds), signal)
}

async function inLocalQueue<T>(
  key: string,
  task: () => Promise<T>,
  signal: AbortSignal | undefined,
  deadline: number,
  timeoutError: () => Error,
): Promise<T> {
  const previous = localTails.get(key) ?? Promise.resolve()
  let release!: () => void
  const turn = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => turn)
  localTails.set(key, tail)
  try {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw timeoutError()
    await new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        clearTimeout(timeout)
        signal?.removeEventListener("abort", aborted)
      }
      const finish = (operation: () => void) => {
        if (settled) return
        settled = true
        cleanup()
        operation()
      }
      const aborted = () => finish(() => reject(abortReason(signal as AbortSignal)))
      const timeout = setTimeout(() => finish(() => reject(timeoutError())), remaining)
      signal?.addEventListener("abort", aborted, { once: true })
      void previous.then(
        () => finish(resolve),
        (error) => finish(() => reject(error)),
      )
      if (signal?.aborted) aborted()
    })
    throwIfAborted(signal)
    return await task()
  } finally {
    release()
    // If this waiter was cancelled before `previous` settled, keep its tail in
    // the queue until the prior owner exits. Deleting it immediately would let
    // a later caller skip the still-active local owner.
    void tail.then(() => {
      if (localTails.get(key) === tail) localTails.delete(key)
    })
  }
}

function isBusy(error: unknown): boolean {
  return (
    error instanceof Error &&
    (/SQLITE_BUSY|database is locked/i.test(error.message) ||
      ("code" in error && String(error.code) === "SQLITE_BUSY"))
  )
}

/**
 * Serialize lifecycle and request/state mutations across manager and Channel processes.
 * SQLite owns the OS lock, so a killed process releases it without stale-file recovery.
 */
export async function withWorkerLock<T>(
  workerId: string,
  task: () => Promise<T>,
  options: { home?: string; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  throwIfAborted(options.signal)
  const dir = workerDir(workerId, options.home)
  await ensurePrivateDir(dir)
  throwIfAborted(options.signal)
  const path = join(dir, ".worker-lock.sqlite")
  const deadline = Date.now() + (options.timeoutMs ?? 30_000)

  return inLocalQueue(
    path,
    async () => {
      throwIfAborted(options.signal)
      if (Date.now() >= deadline) throw new Error(`Timed out waiting for worker lock: ${workerId}`)
      const database = new Database(path, { create: true })
      await chmod(path, 0o600)
      let acquired = false
      try {
        while (!acquired) {
          throwIfAborted(options.signal)
          try {
            database.exec("BEGIN EXCLUSIVE")
            database.exec(
              "CREATE TABLE IF NOT EXISTS openclaude_worker_lock (singleton INTEGER PRIMARY KEY CHECK (singleton = 1))",
            )
            acquired = true
          } catch (error) {
            if (!isBusy(error)) throw error
            if (Date.now() >= deadline) {
              throw new Error(`Timed out waiting for worker lock: ${workerId}`)
            }
            await abortableSleep(25, options.signal)
          }
        }
        throwIfAborted(options.signal)
        return await task()
      } finally {
        if (acquired) {
          try {
            database.exec("COMMIT")
          } catch {
            try {
              database.exec("ROLLBACK")
            } catch {
              // The process is already unwinding; closing releases the OS lock.
            }
          }
        }
        database.close(false)
      }
    },
    options.signal,
    deadline,
    () => new Error(`Timed out waiting for worker lock: ${workerId}`),
  )
}
