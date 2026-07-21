import { describe, expect, test } from "bun:test"
import type {
  PiExtensionAPI,
  PiExtensionContext,
  PiToolDefinition,
  PiZod,
  PiZodType,
} from "../src/omp/pi-types.js"
import { type OmpToolsConfig, registerWorkerTools } from "../src/omp/tools.js"
import { workerId } from "../src/shared/worker-id.js"
import type { WorkerRuntime } from "../src/shared/worker-runtime.js"
import type { PermissionRequest, WorkerSnapshot } from "../src/types.js"
import { FakePickerRuntime, snapshot } from "./fake-picker-runtime.js"

const chain: PiZodType = {
  optional: () => chain,
  describe: () => chain,
  regex: () => chain,
  min: () => chain,
  max: () => chain,
}
const fakeZod: PiZod = {
  object: () => chain,
  string: () => chain,
  number: () => chain,
  boolean: () => chain,
  enum: () => chain,
}

function fakePi(): { pi: PiExtensionAPI; tools: Map<string, PiToolDefinition> } {
  const tools = new Map<string, PiToolDefinition>()
  const pi: PiExtensionAPI = {
    zod: fakeZod,
    on: () => undefined,
    registerTool: (tool) => {
      tools.set(tool.name, tool)
    },
    registerCommand: () => undefined,
    registerFlag: () => undefined,
    getFlag: () => undefined,
    registerProvider: () => undefined,
  }
  return { pi, tools }
}

interface FakeUiScript {
  confirmResults?: boolean[]
}

function fakeContext(hasUI: boolean, script: FakeUiScript = {}) {
  const confirms: Array<{ title: string; message: string }> = []
  const notifications: string[] = []
  const confirmResults = [...(script.confirmResults ?? [])]
  const ctx: PiExtensionContext = {
    hasUI,
    cwd: "/repo",
    sessionManager: { getSessionId: () => "ses-main" },
    setInterval: () => 0,
    setTimeout: () => 0,
    clearTimer: () => undefined,
    ui: {
      select: async () => undefined,
      confirm: async (title, message) => {
        confirms.push({ title, message })
        return confirmResults.length ? (confirmResults.shift() as boolean) : true
      },
      notify: (message) => {
        notifications.push(message)
      },
      setStatus: () => undefined,
      setWidget: () => undefined,
    },
  }
  return { ctx, confirms, notifications }
}

/** Worker-tools runtime backed by the picker fake plus permission recording. */
class FakeToolsRuntime extends FakePickerRuntime implements WorkerRuntime {
  readonly permissionDecisions: Array<{
    workerId: string
    requestId: string
    behavior: "allow" | "deny"
  }> = []
  abortNextPermission: AbortController | undefined

  async listWorkerSnapshots(): Promise<WorkerSnapshot[]> {
    return [...this.workers.values()]
  }

  async decidePermission(
    workerId: string,
    requestId: string,
    behavior: "allow" | "deny",
  ): Promise<{ ok: true; request_id: string; behavior: "allow" | "deny" }> {
    if (this.abortNextPermission) {
      const controller = this.abortNextPermission
      this.abortNextPermission = undefined
      controller.abort(new DOMException("permission delivery aborted", "AbortError"))
      throw controller.signal.reason
    }
    this.permissionDecisions.push({ workerId, requestId, behavior })
    const worker = this.workers.get(workerId)
    if (worker) {
      worker.pending_permissions = worker.pending_permissions.filter(
        (permission) => permission.request_id !== requestId,
      )
    }
    return { ok: true, request_id: requestId, behavior }
  }
}

const config: OmpToolsConfig = {
  autoStart: true,
  worktreeMode: "current",
  waitSeconds: 5,
  acceptDevelopmentChannelRisk: false,
}

function pendingPermission(requestId: string): PermissionRequest {
  return {
    request_id: requestId,
    tool_name: "Bash",
    description: "Run bun test",
    input_preview: "bun test",
    created_at: new Date().toISOString(),
  }
}

function resultText(result: { content: Array<{ text: string }> }): string {
  return result.content.map((item) => item.text).join("\n")
}

describe("OpenClaude omp worker tools", () => {
  test("registers all four tools with conservative approval tiers", () => {
    const { pi, tools } = fakePi()
    registerWorkerTools(pi, config, new FakeToolsRuntime())
    expect([...tools.keys()].sort()).toEqual([
      "claude_permission",
      "claude_send",
      "claude_wait",
      "claude_worker",
    ])
    expect(tools.get("claude_worker")?.approval).toBe("exec")
    expect(tools.get("claude_send")?.approval).toBe("exec")
    expect(tools.get("claude_permission")?.approval).toBe("write")
    for (const tool of tools.values()) expect(tool.loadMode).toBe("essential")
  })

  test("claude_send starts a project worker, waits, and returns the reply", async () => {
    const runtime = new FakeToolsRuntime()
    const { pi, tools } = fakePi()
    registerWorkerTools(pi, config, runtime)
    const { ctx } = fakeContext(true)
    const send = tools.get("claude_send")
    if (!send) throw new Error("claude_send not registered")

    const result = await send.execute("t1", { prompt: "Do work" }, undefined, undefined, ctx)
    expect(resultText(result)).toContain("Claude handled: Do work")
    expect(runtime.starts).toHaveLength(1)
    expect(runtime.starts[0]?.id).toBe(workerId(undefined, undefined, "/repo"))
  })

  test("claude_send refuses a picker-owned worker", async () => {
    const runtime = new FakeToolsRuntime()
    const id = workerId(undefined, undefined, "/repo")
    const owned = snapshot({ id, cwd: "/repo" })
    owned.owner = {
      kind: "omp_picker",
      provider_id: "openclaude",
      session_id: "ses-p",
      agent: "main",
      model: "sonnet",
    }
    runtime.workers.set(id, owned)
    const { pi, tools } = fakePi()
    registerWorkerTools(pi, config, runtime)
    const { ctx } = fakeContext(true)
    const send = tools.get("claude_send")
    if (!send) throw new Error("claude_send not registered")
    await expect(
      send.execute("t1", { prompt: "Do work" }, undefined, undefined, ctx),
    ).rejects.toThrow("reserved for picker session")
  })

  test("bypass launches require an interactive confirmation and fail closed without UI", async () => {
    const runtime = new FakeToolsRuntime()
    const { pi, tools } = fakePi()
    registerWorkerTools(pi, config, runtime)
    const send = tools.get("claude_send")
    if (!send) throw new Error("claude_send not registered")

    const headless = fakeContext(false)
    await expect(
      send.execute(
        "t1",
        { prompt: "Do work", permission_mode: "bypass" },
        undefined,
        undefined,
        headless.ctx,
      ),
    ).rejects.toThrow("requires interactive confirmation")
    expect(runtime.starts).toHaveLength(0)

    const declining = fakeContext(true, { confirmResults: [false] })
    await expect(
      send.execute(
        "t1",
        { prompt: "Do work", permission_mode: "bypass" },
        undefined,
        undefined,
        declining.ctx,
      ),
    ).rejects.toThrow("declined")
    expect(declining.confirms).toHaveLength(1)
    expect(runtime.starts).toHaveLength(0)
  })

  test("configured development-Channel consent is gated for worker and send auto-starts", async () => {
    const runtime = new FakeToolsRuntime()
    const { pi, tools } = fakePi()
    registerWorkerTools(pi, { ...config, acceptDevelopmentChannelRisk: true }, runtime)
    const send = tools.get("claude_send")
    const worker = tools.get("claude_worker")
    if (!send || !worker) throw new Error("worker tools not registered")
    const headless = fakeContext(false)

    await expect(
      send.execute("t1", { prompt: "Do work" }, undefined, undefined, headless.ctx),
    ).rejects.toThrow("accept_development_channel")
    await expect(
      worker.execute("t2", { action: "start" }, undefined, undefined, headless.ctx),
    ).rejects.toThrow("accept_development_channel")
    expect(runtime.starts).toHaveLength(0)

    const interactive = fakeContext(true)
    const controller = new AbortController()
    await worker.execute("t3", { action: "start" }, controller.signal, undefined, interactive.ctx)
    expect(interactive.confirms[0]?.message).toContain("accept_development_channel")
    expect(runtime.starts[0]).toMatchObject({ acceptDevelopmentChannelRisk: true })
    expect(runtime.starts[0]?.signal).toBe(controller.signal)
  })

  test("relays pending Claude permissions through confirm and fails closed headless", async () => {
    const runtime = new FakeToolsRuntime()
    const originalWait = runtime.waitForRequest.bind(runtime)
    const { pi, tools } = fakePi()
    registerWorkerTools(pi, config, runtime)
    const send = tools.get("claude_send")
    if (!send) throw new Error("claude_send not registered")

    const runWithPermission = async (
      hasUI: boolean,
      confirmResults: boolean[],
      permissionId: string,
      prompt: string,
    ) => {
      const context = fakeContext(hasUI, { confirmResults })
      runtime.waitForRequest = async (workerIdArg, requestId, options) => {
        const worker = runtime.workers.get(workerIdArg)
        if (worker && !worker.pending_permissions.length) {
          worker.pending_permissions = [pendingPermission(permissionId)]
        }
        await options?.onPoll?.(await runtime.getRequest(workerIdArg, requestId, options))
        return originalWait(workerIdArg, requestId, options)
      }
      const result = await send.execute("t1", { prompt }, undefined, undefined, context.ctx)
      return { context, result }
    }

    const allowed = await runWithPermission(true, [true], "abcde", "First job")
    expect(allowed.context.confirms.some((item) => item.title.includes("Bash"))).toBe(true)
    expect(runtime.permissionDecisions.at(-1)).toMatchObject({
      requestId: "abcde",
      behavior: "allow",
    })

    const headless = await runWithPermission(false, [], "fghij", "Second job")
    expect(headless.context.confirms).toHaveLength(0)
    expect(runtime.permissionDecisions.at(-1)).toMatchObject({
      requestId: "fghij",
      behavior: "deny",
    })

    await Bun.sleep(2)
    const reused = await runWithPermission(false, [], "abcde", "Third job reuses a short id")
    expect(reused.context.confirms).toHaveLength(0)
    expect(runtime.permissionDecisions.at(-1)).toMatchObject({
      requestId: "abcde",
      behavior: "deny",
    })
  })

  test("retries a pending permission when delivery aborts before Channel claims it", async () => {
    const runtime = new FakeToolsRuntime()
    const id = workerId(undefined, undefined, "/repo")
    const worker = snapshot({ id, cwd: "/repo" })
    worker.pending_permissions = [pendingPermission("abcde")]
    runtime.workers.set(id, worker)
    const request = await runtime.sendMessage(id, "Continue after permission", {
      expectedGeneration: worker.generation,
    })
    const { pi, tools } = fakePi()
    registerWorkerTools(pi, config, runtime)
    const wait = tools.get("claude_wait")
    if (!wait) throw new Error("claude_wait not registered")
    const context = fakeContext(true, { confirmResults: [true] })
    const first = new AbortController()
    runtime.abortNextPermission = first

    await expect(
      wait.execute("t1", { request_id: request.id }, first.signal, undefined, context.ctx),
    ).rejects.toThrow("permission delivery aborted")
    expect(worker.pending_permissions).toHaveLength(1)
    expect(runtime.permissionDecisions).toHaveLength(0)

    const result = await wait.execute(
      "t2",
      { request_id: request.id },
      undefined,
      undefined,
      context.ctx,
    )
    expect(resultText(result)).toContain("Claude handled: Continue after permission")
    expect(runtime.permissionDecisions).toEqual([
      { workerId: id, requestId: "abcde", behavior: "allow" },
    ])
    expect(context.confirms).toHaveLength(1)
  })

  test("claude_permission allow requires confirmation; deny does not", async () => {
    const runtime = new FakeToolsRuntime()
    const id = workerId(undefined, undefined, "/repo")
    const worker = snapshot({ id, cwd: "/repo" })
    worker.pending_permissions = [pendingPermission("abcde")]
    runtime.workers.set(id, worker)
    const { pi, tools } = fakePi()
    registerWorkerTools(pi, config, runtime)
    const permission = tools.get("claude_permission")
    if (!permission) throw new Error("claude_permission not registered")

    const headless = fakeContext(false)
    await expect(
      permission.execute(
        "t1",
        { request_id: "abcde", behavior: "allow" },
        undefined,
        undefined,
        headless.ctx,
      ),
    ).rejects.toThrow("interactive confirmation")

    const denyResult = await permission.execute(
      "t2",
      { request_id: "abcde", behavior: "deny" },
      undefined,
      undefined,
      headless.ctx,
    )
    expect(resultText(denyResult)).toContain("Denied")
    expect(runtime.permissionDecisions.at(-1)).toMatchObject({
      requestId: "abcde",
      behavior: "deny",
    })
  })

  test("claude_worker stop requires confirmation and fails closed without UI", async () => {
    const runtime = new FakeToolsRuntime()
    const id = workerId(undefined, undefined, "/repo")
    runtime.workers.set(id, snapshot({ id, cwd: "/repo" }))
    const { pi, tools } = fakePi()
    registerWorkerTools(pi, config, runtime)
    const workerTool = tools.get("claude_worker")
    if (!workerTool) throw new Error("claude_worker not registered")

    const headless = fakeContext(false)
    await expect(
      workerTool.execute("t1", { action: "stop" }, undefined, undefined, headless.ctx),
    ).rejects.toThrow("requires interactive confirmation")
    expect(runtime.stopAttempts).toHaveLength(0)

    const declining = fakeContext(true, { confirmResults: [false] })
    await expect(
      workerTool.execute("t2", { action: "stop" }, undefined, undefined, declining.ctx),
    ).rejects.toThrow("declined")
    expect(runtime.stopAttempts).toHaveLength(0)

    const approving = fakeContext(true, { confirmResults: [true] })
    const stopped = await workerTool.execute(
      "t3",
      { action: "stop" },
      undefined,
      undefined,
      approving.ctx,
    )
    expect(resultText(stopped)).toContain("Stopped")
    expect(runtime.stopAttempts).toHaveLength(1)
  })

  test("claude_worker list and status are scoped to the project", async () => {
    const runtime = new FakeToolsRuntime()
    const inside = snapshot({ id: "here", cwd: "/repo" })
    const outside = snapshot({ id: "elsewhere", cwd: "/somewhere-else" })
    runtime.workers.set(inside.id, inside)
    runtime.workers.set(outside.id, outside)
    const { pi, tools } = fakePi()
    registerWorkerTools(pi, config, runtime)
    const workerTool = tools.get("claude_worker")
    if (!workerTool) throw new Error("claude_worker not registered")
    const { ctx } = fakeContext(true)

    const list = await workerTool.execute("t1", { action: "list" }, undefined, undefined, ctx)
    expect(resultText(list)).toContain("here")
    expect(resultText(list)).not.toContain("elsewhere")

    await expect(
      workerTool.execute(
        "t2",
        { action: "status", worker: "elsewhere" },
        undefined,
        undefined,
        ctx,
      ),
    ).rejects.toThrow("unavailable in this project")
  })
})
