import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type OpenClaudeServerRuntime } from "../src/opencode/server.js"
import {
  filterProjectWorkers,
  ProjectWorkerAccess,
  projectScope,
  unavailableWorkerMessage,
  type WorkerRegistry,
} from "../src/shared/project-workers.js"
import { PROTOCOL_VERSION, type StartWorkerOptions, type WorkerSnapshot } from "../src/types.js"

const cleanup: string[] = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function git(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn([Bun.which("git") ?? "git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (exitCode !== 0) throw new Error(stderr.trim() || `git exited ${exitCode}`)
  return stdout.trim()
}

async function initRepo(path: string): Promise<void> {
  await mkdir(path, { recursive: true })
  await git(path, "init", "-q", "-b", "main")
  await writeFile(join(path, "README.md"), "scope test\n")
  await git(path, "add", "README.md")
  await git(
    path,
    "-c",
    "user.name=OpenClaude Test",
    "-c",
    "user.email=openclaude@example.invalid",
    "commit",
    "-q",
    "-m",
    "initial",
  )
}

function worker(id: string, cwd: string): WorkerSnapshot {
  const now = new Date().toISOString()
  return {
    protocol_version: PROTOCOL_VERSION,
    generation: crypto.randomUUID(),
    id,
    phase: "offline",
    session_id: `secret-session-for-${id}`,
    tmux_session: `secret-tmux-for-${id}`,
    cwd,
    original_cwd: cwd,
    worktree: { mode: "current" },
    created_at: now,
    updated_at: now,
    pending_permissions: [],
    online: false,
    recent_events: [],
  }
}

class FakeRegistry implements WorkerRegistry {
  constructor(readonly workers: WorkerSnapshot[]) {}

  async listWorkerSnapshots(): Promise<WorkerSnapshot[]> {
    return this.workers
  }

  async workerSnapshot(id: string): Promise<WorkerSnapshot | undefined> {
    return this.workers.find((entry) => entry.id === id)
  }
}

describe("project-scoped named workers", () => {
  test("treats linked Git worktrees as one project and rejects a different repository", async () => {
    const container = await mkdtemp(join(tmpdir(), "openclaude-project-scope-"))
    cleanup.push(container)
    const main = join(container, "main")
    const linked = join(container, "linked")
    const foreign = join(container, "foreign")
    await initRepo(main)
    await git(main, "worktree", "add", "-q", "-b", "linked-test", linked)
    await initRepo(foreign)

    expect(await projectScope(linked)).toEqual(await projectScope(main))
    expect(await projectScope(foreign)).not.toEqual(await projectScope(main))

    const localWorker = worker("local", main)
    const linkedWorker = worker("linked", linked)
    const foreignWorker = worker("foreign", foreign)
    const access = new ProjectWorkerAccess(
      linked,
      new FakeRegistry([localWorker, linkedWorker, foreignWorker]),
    )

    expect((await access.list()).map((entry) => entry.id)).toEqual(["local", "linked"])
    expect(
      (await filterProjectWorkers(linked, [localWorker, linkedWorker, foreignWorker])).map(
        (entry) => entry.id,
      ),
    ).toEqual(["local", "linked"])
    expect(await access.require("local")).toBe(localWorker)
    expect(await access.require("linked")).toBe(linkedWorker)

    const expected = unavailableWorkerMessage("foreign")
    await expect(access.require("foreign")).rejects.toThrow(expected)
    await expect(access.require("missing")).rejects.toThrow(unavailableWorkerMessage("missing"))
    try {
      await access.require("foreign")
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      expect(message).toBe(expected)
      expect(message).not.toContain(foreign)
      expect(message).not.toContain(foreignWorker.session_id)
      expect(message).not.toContain(foreignWorker.tmux_session)
    }
  })

  test("uses exact canonical directory identity outside Git", async () => {
    const container = await mkdtemp(join(tmpdir(), "openclaude-directory-scope-"))
    cleanup.push(container)
    const local = join(container, "local")
    const alias = join(container, "local-alias")
    const foreign = join(container, "foreign")
    await mkdir(local)
    await mkdir(foreign)
    await symlink(local, alias)

    expect(await projectScope(alias)).toEqual(await projectScope(local))
    expect(await projectScope(foreign)).not.toEqual(await projectScope(local))

    const localWorker = worker("local", local)
    const foreignWorker = worker("foreign", foreign)
    const access = new ProjectWorkerAccess(alias, new FakeRegistry([localWorker, foreignWorker]))

    expect((await access.list()).map((entry) => entry.id)).toEqual(["local"])
    expect(
      (await filterProjectWorkers(alias, [localWorker, foreignWorker])).map((entry) => entry.id),
    ).toEqual(["local"])
    expect(await access.optional("local")).toBe(localWorker)
    expect(await access.optional("missing")).toBeUndefined()
    await expect(access.optional("foreign")).rejects.toThrow(unavailableWorkerMessage("foreign"))
  })

  test("OpenCode tools do not disclose or operate on a worker from another project", async () => {
    const container = await mkdtemp(join(tmpdir(), "openclaude-tool-scope-"))
    cleanup.push(container)
    const local = join(container, "local")
    const foreign = join(container, "foreign-secret-directory")
    await mkdir(local)
    await mkdir(foreign)

    const localWorker = { ...worker("local", local), online: true }
    const foreignWorker = { ...worker("foreign", foreign), online: true }
    const operationCalls: string[] = []
    const runtime: OpenClaudeServerRuntime = {
      async listWorkerSnapshots() {
        return [localWorker, foreignWorker]
      },
      async workerSnapshot(id) {
        return [localWorker, foreignWorker].find((entry) => entry.id === id)
      },
      async decidePermission() {
        operationCalls.push("decidePermission")
        throw new Error("unexpected decidePermission call")
      },
      async sendMessage() {
        operationCalls.push("sendMessage")
        throw new Error("unexpected sendMessage call")
      },
      async startWorker() {
        operationCalls.push("startWorker")
        throw new Error("unexpected startWorker call")
      },
      async stopWorker() {
        operationCalls.push("stopWorker")
        throw new Error("unexpected stopWorker call")
      },
      async waitForRequest() {
        operationCalls.push("waitForRequest")
        throw new Error("unexpected waitForRequest call")
      },
    }

    const server = createServer(runtime)
    const hooks = await server({ directory: local } as never, { autoStart: false })
    type ExecutableTool = {
      execute(args: never, context: never): Promise<unknown>
    }
    const tools = hooks.tool as unknown as Record<string, ExecutableTool>
    let askCount = 0
    const context = {
      directory: local,
      abort: new AbortController().signal,
      metadata() {},
      async ask() {
        askCount += 1
      },
    }
    const execute = (name: string, args: Record<string, unknown>) => {
      const selected = tools[name]
      if (!selected) throw new Error(`Missing test tool ${name}`)
      return selected.execute(args as never, context as never)
    }
    const rejectionMessage = async (request: Promise<unknown>): Promise<string> => {
      try {
        await request
        return "request unexpectedly succeeded"
      } catch (error) {
        return error instanceof Error ? error.message : String(error)
      }
    }

    const list = String(await execute("claude_worker", { action: "list" }))
    expect(list).toContain("local:")
    expect(list).not.toContain("foreign:")
    expect(list).not.toContain(foreign)
    expect(list).not.toContain(foreignWorker.session_id)
    expect(list).not.toContain(foreignWorker.tmux_session)

    const expected = unavailableWorkerMessage("foreign")
    const foreignRequests = [
      () => execute("claude_worker", { action: "status", worker: "foreign" }),
      () => execute("claude_worker", { action: "start", worker: "foreign" }),
      () => execute("claude_worker", { action: "stop", worker: "foreign" }),
      () =>
        execute("claude_send", {
          worker: "foreign",
          prompt: "do not deliver this",
          start_if_missing: false,
        }),
      () =>
        execute("claude_wait", {
          worker: "foreign",
          request_id: "secret-request-id",
          wait_seconds: 0,
        }),
      () =>
        execute("claude_permission", {
          worker: "foreign",
          request_id: "abcde",
          behavior: "allow",
        }),
    ]
    for (const request of foreignRequests) {
      expect(await rejectionMessage(request())).toBe(expected)
    }
    expect(
      await rejectionMessage(execute("claude_worker", { action: "status", worker: "missing" })),
    ).toBe(unavailableWorkerMessage("missing"))
    expect(operationCalls).toEqual([])
    expect(askCount).toBe(0)
  })

  test("configured launch risks still prompt and named starts carry an atomic absence fence", async () => {
    const local = await mkdtemp(join(tmpdir(), "openclaude-configured-bypass-"))
    cleanup.push(local)
    let current: WorkerSnapshot | undefined
    let launched: StartWorkerOptions | undefined
    const runtime: OpenClaudeServerRuntime = {
      async listWorkerSnapshots() {
        return current ? [current] : []
      },
      async workerSnapshot(id) {
        return current?.id === id ? current : undefined
      },
      async startWorker(options) {
        launched = options
        current = { ...worker(options.id, options.cwd), online: true }
        return current
      },
      async decidePermission() {
        throw new Error("unexpected permission decision")
      },
      async sendMessage() {
        const now = new Date().toISOString()
        return {
          protocol_version: PROTOCOL_VERSION,
          id: "request-configured-risk",
          text: "do work",
          phase: "working",
          created_at: now,
          updated_at: now,
          replies: [],
        }
      },
      async stopWorker() {
        throw new Error("unexpected stop")
      },
      async waitForRequest() {
        throw new Error("unexpected wait")
      },
    }
    const server = createServer(runtime)
    const hooks = await server({ directory: local } as never, {
      autoStart: false,
      permissionMode: "bypass",
      acceptDevelopmentChannelRisk: true,
    })
    const selected = (
      hooks.tool as unknown as Record<
        string,
        { execute(args: never, context: never): Promise<unknown> }
      >
    ).claude_worker
    if (!selected) throw new Error("missing claude_worker tool")
    const asks: unknown[] = []
    const abort = new AbortController().signal
    const context = {
      directory: local,
      abort,
      metadata() {},
      async ask(input: unknown) {
        asks.push(input)
      },
    }
    await selected.execute(
      { action: "start", worker: "configured-bypass" } as never,
      context as never,
    )

    expect(asks).toHaveLength(1)
    expect(asks[0]).toMatchObject({
      permission: "claude_worker_dangerous",
      metadata: {
        worker: "configured-bypass",
        risks: ["bypass_permissions", "accept_development_channel"],
      },
    })
    expect(launched).toMatchObject({
      permissionMode: "bypass",
      acceptDevelopmentChannelRisk: true,
      expectedPreviousGeneration: null,
    })
    expect((launched as StartWorkerOptions | undefined)?.signal).toBe(abort)

    current = undefined
    launched = undefined
    asks.length = 0
    const send = (
      hooks.tool as unknown as Record<
        string,
        { execute(args: never, context: never): Promise<unknown> }
      >
    ).claude_send
    if (!send) throw new Error("missing claude_send tool")
    await send.execute(
      {
        worker: "configured-send",
        prompt: "do work",
        start_if_missing: true,
        wait_seconds: 0,
      } as never,
      context as never,
    )
    expect(asks[0]).toMatchObject({
      metadata: {
        worker: "configured-send",
        risks: ["bypass_permissions", "accept_development_channel"],
      },
    })
    expect(launched).toMatchObject({
      acceptDevelopmentChannelRisk: true,
      expectedPreviousGeneration: null,
    })
    expect((launched as StartWorkerOptions | undefined)?.signal).toBe(abort)
  })
})
