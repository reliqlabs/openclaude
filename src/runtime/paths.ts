import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"

export function runtimeRoot(override?: string): string {
  return resolve(
    override ??
      process.env.OPENCLAUDE_HOME ??
      join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "openclaude"),
  )
}

export function assertWorkerId(id: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(id)) {
    throw new Error(
      "Worker id must be 1-64 characters and contain only letters, numbers, dot, underscore, or dash",
    )
  }
  return id
}

export function assertRequestId(id: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id)) {
    throw new Error(
      "Request id must be 1-128 characters and contain only letters, numbers, dot, underscore, or dash",
    )
  }
  return id
}

export function assertWorktreeName(name: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name)) {
    throw new Error(
      "Worktree name must be 1-64 characters and contain only letters, numbers, dot, underscore, or dash",
    )
  }
  return name
}

export function assertGitRef(ref: string): string {
  if (!ref || ref.startsWith("-") || /[\0\r\n]/.test(ref)) {
    throw new Error(
      "Base ref must be a non-empty Git revision and may not begin with '-' or contain control characters",
    )
  }
  return ref
}

export function workerDir(id: string, home?: string): string {
  return join(runtimeRoot(home), "workers", assertWorkerId(id))
}

export const workerPaths = (id: string, home?: string) => {
  const dir = workerDir(id, home)
  return {
    dir,
    state: join(dir, "state.json"),
    status: join(dir, "status.json"),
    token: join(dir, "token"),
    mcp: join(dir, "mcp.json"),
    settings: join(dir, "settings.json"),
    events: join(dir, "events.jsonl"),
    requests: join(dir, "requests"),
    debug: join(dir, "claude-debug.log"),
  }
}

export async function ensurePrivateDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 })
  await chmod(path, 0o700)
}

export async function atomicWriteJson(path: string, value: unknown, mode = 0o600): Promise<void> {
  await ensurePrivateDir(dirname(path))
  const temp = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode })
  await rename(temp, path)
  await chmod(path, mode)
}

export async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

export async function writePrivateText(path: string, value: string): Promise<void> {
  await ensurePrivateDir(dirname(path))
  await writeFile(path, value, { mode: 0o600 })
  await chmod(path, 0o600)
}
