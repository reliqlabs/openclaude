import { realpath } from "node:fs/promises"
import { resolve } from "node:path"
import type { WorkerSnapshot } from "../types.js"

export interface WorkerRegistry {
  listWorkerSnapshots(): Promise<WorkerSnapshot[]>
  workerSnapshot(id: string): Promise<WorkerSnapshot | undefined>
}

interface ProjectScope {
  kind: "git" | "directory"
  path: string
}

async function canonicalPath(path: string): Promise<string> {
  const absolute = resolve(path)
  try {
    return await realpath(absolute)
  } catch {
    return absolute
  }
}

async function gitCommonDirectory(cwd: string): Promise<string | undefined> {
  const git = Bun.which("git")
  if (!git) return undefined
  try {
    const child = Bun.spawn([git, "rev-parse", "--git-common-dir"], {
      cwd,
      stdout: "pipe",
      stderr: "ignore",
    })
    const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
    if (exitCode !== 0 || !stdout.trim()) return undefined
    return canonicalPath(resolve(cwd, stdout.trim()))
  } catch {
    return undefined
  }
}

export async function projectScope(cwd: string): Promise<ProjectScope> {
  const directory = await canonicalPath(cwd)
  const commonDirectory = await gitCommonDirectory(directory)
  return commonDirectory
    ? { kind: "git", path: commonDirectory }
    : { kind: "directory", path: directory }
}

function sameScope(left: ProjectScope, right: ProjectScope): boolean {
  return left.kind === right.kind && left.path === right.path
}

export async function filterProjectWorkers(
  directory: string,
  workers: readonly WorkerSnapshot[],
): Promise<WorkerSnapshot[]> {
  const scope = await projectScope(directory)
  const membership = await Promise.all(
    workers.map(async (worker) => sameScope(scope, await projectScope(worker.original_cwd))),
  )
  return workers.filter((_, index) => membership[index])
}

export function unavailableWorkerMessage(id: string): string {
  return `Claude worker ${id} is unavailable in this project.`
}

/**
 * Restrict named-worker discovery and operations to one project. Git linked
 * worktrees share a project through their canonical common directory; outside
 * Git, only the exact canonical directory is considered the same project.
 */
export class ProjectWorkerAccess {
  private readonly scope: Promise<ProjectScope>

  constructor(
    directory: string,
    private readonly registry: WorkerRegistry,
  ) {
    this.scope = projectScope(directory)
  }

  private async belongs(worker: WorkerSnapshot): Promise<boolean> {
    return sameScope(await this.scope, await projectScope(worker.original_cwd))
  }

  async list(): Promise<WorkerSnapshot[]> {
    const workers = await this.registry.listWorkerSnapshots()
    const membership = await Promise.all(workers.map((worker) => this.belongs(worker)))
    return workers.filter((_, index) => membership[index])
  }

  /** Return a scoped worker, return undefined if absent, and reject a foreign worker. */
  async optional(id: string): Promise<WorkerSnapshot | undefined> {
    const worker = await this.registry.workerSnapshot(id)
    if (!worker) return undefined
    if (!(await this.belongs(worker))) throw new Error(unavailableWorkerMessage(id))
    return worker
  }

  /** Reject absent and foreign workers with the same non-disclosing error. */
  async require(id: string): Promise<WorkerSnapshot> {
    const worker = await this.optional(id)
    if (!worker) throw new Error(unavailableWorkerMessage(id))
    return worker
  }
}
