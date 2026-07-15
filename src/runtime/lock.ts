import { Database } from "bun:sqlite"
import { chmod } from "node:fs/promises"
import { join } from "node:path"
import { ensurePrivateDir, workerDir } from "./paths.js"

const localTails = new Map<string, Promise<void>>()

async function inLocalQueue<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = localTails.get(key) ?? Promise.resolve()
  let release!: () => void
  const turn = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => turn)
  localTails.set(key, tail)
  await previous
  try {
    return await task()
  } finally {
    release()
    if (localTails.get(key) === tail) localTails.delete(key)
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
  options: { home?: string; timeoutMs?: number } = {},
): Promise<T> {
  const dir = workerDir(workerId, options.home)
  await ensurePrivateDir(dir)
  const path = join(dir, ".worker-lock.sqlite")
  const deadline = Date.now() + (options.timeoutMs ?? 30_000)

  return inLocalQueue(path, async () => {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for worker lock: ${workerId}`)
    const database = new Database(path, { create: true })
    await chmod(path, 0o600)
    let acquired = false
    try {
      while (!acquired) {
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
          await Bun.sleep(25)
        }
      }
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
  })
}
