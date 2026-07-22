import { afterEach, describe, expect, test } from "bun:test"
import type { ClaudeEffort } from "../src/manager.js"
import type { PiAssistantMessage, PiAssistantMessageEvent, PiContext } from "../src/omp/pi-types.js"
import { createOmpPickerProvider, type OmpPickerProvider } from "../src/omp/provider.js"
import { digest, pickerWorkerId } from "../src/picker/core.js"
import { MISSING_ACTIVE_REQUEST_ERROR } from "../src/runtime/reconcile.js"
import { FakePickerRuntime, snapshot } from "./fake-picker-runtime.js"

const providers: OmpPickerProvider[] = []
afterEach(async () => {
  await Promise.all(providers.splice(0).map((provider) => provider.close()))
})

const effortCalls: Array<{ workerId: string; level: ClaudeEffort; generation?: string }> = []
const DEFAULT_OMP_TOOLS = [
  { name: "read" },
  { name: "grep" },
  { name: "glob" },
  { name: "bash" },
  { name: "edit" },
  { name: "write" },
  { name: "web_search" },
]
afterEach(() => {
  effortCalls.length = 0
})

function makeProvider(
  runtime: FakePickerRuntime,
  getSessionId: () => string | undefined = () => undefined,
): OmpPickerProvider {
  const provider = createOmpPickerProvider({
    defaultDirectory: "/repo",
    waitSeconds: 5,
    runtime,
    cancelGraceMs: 5,
    getSessionId,
    setEffort: async (workerId, level, _home, generation) => {
      effortCalls.push({ workerId, level, ...(generation ? { generation } : {}) })
      const worker = runtime.workers.get(workerId)
      if (worker?.status) worker.status.effort = { level }
      return true
    },
  })
  providers.push(provider)
  return provider
}

async function runTurn(
  provider: OmpPickerProvider,
  context: PiContext,
  options: Record<string, unknown> = {},
  injectDefaultTools = true,
): Promise<{ events: PiAssistantMessageEvent[]; message: PiAssistantMessage }> {
  const streamSimple = provider.providerConfig().streamSimple
  if (!streamSimple) throw new Error("provider config lacks streamSimple")
  const effectiveContext =
    !injectDefaultTools || Object.hasOwn(context, "tools")
      ? context
      : { ...context, tools: DEFAULT_OMP_TOOLS }
  const stream = streamSimple({ id: "sonnet", provider: provider.providerId }, effectiveContext, {
    sessionId: "ses-main",
    cwd: "/repo",
    ...options,
  })
  const events: PiAssistantMessageEvent[] = []
  for await (const event of stream) events.push(event)
  const terminal = events.at(-1)
  if (terminal?.type === "done") return { events, message: terminal.message }
  if (terminal?.type === "error") return { events, message: terminal.error }
  throw new Error(`stream ended without a terminal event: ${terminal?.type}`)
}

describe("OpenClaude omp picker provider", () => {
  test("uses compact names and current Claude model limits in omp", () => {
    const provider = makeProvider(new FakePickerRuntime())
    expect(
      provider.providerConfig().models?.map(({ id, name, contextWindow, maxTokens }) => ({
        id,
        name,
        contextWindow,
        maxTokens,
      })),
    ).toEqual([
      { id: "sonnet", name: "OC Sonnet", contextWindow: 1_000_000, maxTokens: 64_000 },
      { id: "opus", name: "OC Opus", contextWindow: 1_000_000, maxTokens: 64_000 },
      { id: "fable", name: "OC Fable", contextWindow: 1_000_000, maxTokens: 64_000 },
    ])
  })

  test("streams a full turn from a capture-only worker with usage", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    const { events, message } = await runTurn(provider, {
      messages: [{ role: "user", content: "Do work" }],
    })

    expect(events[0]?.type).toBe("start")
    expect(events.some((event) => event.type === "text_delta")).toBe(true)
    expect(message.stopReason).toBe("stop")
    expect(message.content).toContainEqual({ type: "text", text: "Claude handled: Do work" })
    expect(message.usage).toMatchObject({ input: 30, output: 5, totalTokens: 35 })
    // omp dereferences usage.cost.total unconditionally; it must always exist.
    expect(message.usage.cost).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    })
    expect(runtime.starts).toHaveLength(1)
    expect(runtime.starts[0]).toMatchObject({
      cwd: "/repo",
      worktreeMode: "current",
      model: "sonnet",
      permissionMode: "manual",
      tools: [],
      strictMcpConfig: true,
      settingSources: [],
      disableAutoMemory: true,
      owner: {
        kind: "omp_picker",
        provider_id: provider.providerId,
        session_id: "ses-main",
        model: "sonnet",
        agent: "primary",
      },
    })
    expect(runtime.sends[0]?.hostTools?.map((tool) => tool.name)).toEqual(
      DEFAULT_OMP_TOOLS.map((tool) => tool.name),
    )
    expect(runtime.sends[0]?.hostToolChoice).toBe("auto")
    expect(runtime.sends[0]?.text).toContain("<openclaude-omp-tool-bridge>")
  })

  test("identical retries reuse the same request without a second send", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    const context: PiContext = { messages: [{ role: "user", content: "Do work" }] }
    await runTurn(provider, context)
    const retry = await runTurn(provider, context)
    expect(retry.message.stopReason).toBe("stop")
    expect(runtime.starts).toHaveLength(1)
    expect(runtime.sends).toHaveLength(1)
  })

  test("sends only the new turn while history matches, fresh-bootstraps on divergence", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    await runTurn(provider, { messages: [{ role: "user", content: "First turn" }] })
    const reply = "Claude handled: First turn"
    const assistant: PiContext["messages"][number] = {
      role: "assistant",
      content: [{ type: "text", text: reply }],
      api: "openclaude-channel",
      provider: "openclaude",
      model: "sonnet",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 1,
    }
    await runTurn(provider, {
      messages: [
        { role: "user", content: "First turn" },
        assistant,
        { role: "user", content: "Second turn" },
      ],
    })
    expect(runtime.starts).toHaveLength(1)
    expect(runtime.sends.at(-1)?.text.startsWith("Second turn\n\n")).toBe(true)

    await runTurn(provider, {
      messages: [
        { role: "user", content: "A different earlier turn" },
        { ...assistant, content: [{ type: "text", text: "A different answer" }] },
        { role: "user", content: "Continue from the reverted history" },
      ],
    })
    expect(runtime.starts).toHaveLength(2)
    expect(runtime.starts.at(-1)).toMatchObject({ resume: false, replace: true })
    expect(runtime.sends.at(-1)?.text).toContain("taking over an existing omp conversation")
    expect(runtime.sends.at(-1)?.text).toContain("A different earlier turn")
  })

  test("maps a subscription rate limit to an error event", async () => {
    const runtime = new FakePickerRuntime()
    runtime.outcome = "rate_limit"
    const provider = makeProvider(runtime)
    const { message } = await runTurn(provider, {
      messages: [{ role: "user", content: "More work" }],
    })
    expect(message.stopReason).toBe("error")
    expect(message.errorMessage).toContain("rate limit")
    expect(message.errorStatus).toBe(429)
  })

  test("returns questions as a normal final text turn", async () => {
    const runtime = new FakePickerRuntime()
    runtime.outcome = "question"
    const provider = makeProvider(runtime)
    const { message } = await runTurn(provider, {
      messages: [{ role: "user", content: "Choose" }],
    })
    expect(message.stopReason).toBe("stop")
    expect(message.content).toContainEqual({ type: "text", text: "Which branch should I use?" })
  })

  test("rejects unknown models without touching any worker", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    const streamSimple = provider.providerConfig().streamSimple
    if (!streamSimple) throw new Error("provider config lacks streamSimple")
    const stream = streamSimple(
      { id: "haiku", provider: provider.providerId },
      { messages: [{ role: "user", content: "Do work" }] },
      { sessionId: "ses-main", cwd: "/repo" },
    )
    const events: PiAssistantMessageEvent[] = []
    for await (const event of stream) events.push(event)
    const terminal = events.at(-1)
    expect(terminal?.type).toBe("error")
    if (terminal?.type === "error") {
      expect(terminal.error.errorMessage).toContain("unsupported OpenClaude model")
    }
    expect(runtime.starts).toHaveLength(0)
  })

  test("an aborted signal ends the stream with an aborted event and resets the worker", async () => {
    const runtime = new FakePickerRuntime()
    runtime.deferWait = true
    const provider = makeProvider(runtime)
    const controller = new AbortController()
    const streamSimple = provider.providerConfig().streamSimple
    if (!streamSimple) throw new Error("provider config lacks streamSimple")
    const stream = streamSimple(
      { id: "sonnet", provider: provider.providerId },
      { messages: [{ role: "user", content: "Long shared turn" }] },
      { sessionId: "ses-main", cwd: "/repo", signal: controller.signal },
    )
    const events: PiAssistantMessageEvent[] = []
    const consumed = (async () => {
      for await (const event of stream) events.push(event)
    })()
    for (let attempt = 0; attempt < 100 && runtime.sends.length === 0; attempt++) {
      await Bun.sleep(5)
    }
    controller.abort("user steered away")
    await consumed
    const terminal = events.at(-1)
    expect(terminal?.type).toBe("error")
    if (terminal?.type === "error") {
      expect(terminal.reason).toBe("aborted")
      expect(terminal.error.errorStatus).toBe(499)
    }

    // After the grace window the abandoned turn fences and stops its worker.
    for (let attempt = 0; attempt < 100 && runtime.stopAttempts.length === 0; attempt++) {
      await Bun.sleep(5)
    }
    expect(runtime.stopAttempts.length).toBeGreaterThanOrEqual(1)
  })

  test("uses the tracked session id when the host omits one and separates sessions", async () => {
    const runtime = new FakePickerRuntime()
    let current: string | undefined = "ses-a"
    const provider = makeProvider(runtime, () => current)
    await runTurn(
      provider,
      { messages: [{ role: "user", content: "Do work" }] },
      { sessionId: undefined },
    )
    current = "ses-b"
    await runTurn(
      provider,
      { messages: [{ role: "user", content: "Do work" }] },
      { sessionId: undefined },
    )
    expect(runtime.starts).toHaveLength(2)
    expect(runtime.starts[0]?.id).not.toBe(runtime.starts[1]?.id)
  })

  test("stops one-shot side-session workers after their stream settles", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    await runTurn(
      provider,
      { messages: [{ role: "user", content: "Generate a handoff" }] },
      { sessionId: "ses-main:side:1" },
    )
    const worker = [...runtime.workers.values()][0]
    if (!worker) throw new Error("expected a side-request worker")
    expect(runtime.starts[0]).toMatchObject({
      permissionMode: "manual",
      tools: [],
      strictMcpConfig: true,
      settingSources: [],
      disableAutoMemory: true,
    })
    for (let attempt = 0; attempt < 100 && runtime.stopAttempts.length === 0; attempt++) {
      await Bun.sleep(1)
    }
    expect(runtime.stopAttempts).toContainEqual({
      id: worker.id,
      expectedGeneration: worker.generation,
    })
    expect(worker.online).toBe(false)
  })

  test("replaces a same-owner side worker whose persisted launch policy is unsafe", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    const id = pickerWorkerId("/repo", "ses-main:side", "sonnet", "side")
    const unsafe = snapshot({
      id,
      cwd: "/repo",
      worktreeMode: "current",
      model: "sonnet",
      permissionMode: "plan",
      owner: {
        kind: "omp_picker",
        provider_id: provider.providerId,
        session_id: "ses-main:side",
        agent: "side",
        model: "sonnet",
      },
    })
    runtime.workers.set(id, unsafe)

    await runTurn(
      provider,
      { messages: [{ role: "user", content: "Generate a handoff safely" }] },
      { sessionId: "ses-main:side:legacy" },
    )

    expect(runtime.stopAttempts).toContainEqual({
      id,
      expectedGeneration: unsafe.generation,
    })
    expect(runtime.starts).toHaveLength(1)
    expect(runtime.starts[0]).toMatchObject({
      id,
      permissionMode: "manual",
      tools: [],
      strictMcpConfig: true,
      settingSources: [],
      disableAutoMemory: true,
    })
  })

  test("recovers an abandoned busy side generation after provider restart", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    const id = pickerWorkerId("/repo", "ses-main:side", "sonnet", "side")
    const abandoned = snapshot({
      id,
      cwd: "/repo",
      worktreeMode: "current",
      model: "sonnet",
      permissionMode: "manual",
      tools: [],
      strictMcpConfig: true,
      settingSources: [],
      disableAutoMemory: true,
      owner: {
        kind: "omp_picker",
        provider_id: provider.providerId,
        session_id: "ses-main:side",
        agent: "side",
        model: "sonnet",
      },
    })
    abandoned.phase = "busy"
    abandoned.active_request_id = "request-from-crashed-host"
    runtime.workers.set(id, abandoned)

    const { message } = await runTurn(
      provider,
      { messages: [{ role: "user", content: "Generate a fresh handoff" }] },
      { sessionId: "ses-main:side:after-restart" },
    )

    expect(message.stopReason).toBe("stop")
    expect(runtime.stopAttempts).toContainEqual({
      id,
      expectedGeneration: abandoned.generation,
    })
    expect(runtime.starts).toHaveLength(1)
    expect(runtime.sends).toHaveLength(1)
  })

  test("fresh-recovers an owned worker whose active request record disappeared", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    const id = pickerWorkerId("/repo", "ses-missing-record", "sonnet")
    const missing = snapshot({
      id,
      cwd: "/repo",
      worktreeMode: "current",
      model: "sonnet",
      permissionMode: "manual",
      tools: [],
      strictMcpConfig: true,
      settingSources: [],
      disableAutoMemory: true,
      owner: {
        kind: "omp_picker",
        provider_id: provider.providerId,
        session_id: "ses-missing-record",
        agent: "primary",
        model: "sonnet",
      },
    })
    missing.phase = "finishing"
    missing.active_request_id = "missing-request"
    missing.error = `${MISSING_ACTIVE_REQUEST_ERROR}: durable request missing-request is missing`
    runtime.workers.set(id, missing)

    const { message } = await runTurn(
      provider,
      { messages: [{ role: "user", content: "Recover and continue" }] },
      { sessionId: "ses-missing-record" },
    )

    expect(message.stopReason).toBe("stop")
    expect(runtime.starts).toHaveLength(1)
    expect(runtime.starts[0]).toMatchObject({
      id,
      resume: false,
      replace: true,
      expectedPreviousGeneration: missing.generation,
    })
    expect(runtime.sends).toHaveLength(1)
  })

  test("does not fresh-recover when a Claude error mimics the missing-record sentinel", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    const id = pickerWorkerId("/repo", "ses-sentinel-spoof", "sonnet")
    const worker = snapshot({
      id,
      cwd: "/repo",
      worktreeMode: "current",
      model: "sonnet",
      permissionMode: "manual",
      tools: [],
      strictMcpConfig: true,
      settingSources: [],
      disableAutoMemory: true,
      owner: {
        kind: "omp_picker",
        provider_id: provider.providerId,
        session_id: "ses-sentinel-spoof",
        agent: "primary",
        model: "sonnet",
      },
    })
    const now = new Date().toISOString()
    worker.phase = "finishing"
    worker.active_request_id = "existing-request"
    worker.error = `${MISSING_ACTIVE_REQUEST_ERROR}: user-controlled lookalike`
    runtime.workers.set(id, worker)
    runtime.requests.set("existing-request", {
      protocol_version: 1,
      id: "existing-request",
      text: "Existing work",
      phase: "finishing",
      created_at: now,
      updated_at: now,
      replies: [
        {
          kind: "error",
          text: `${MISSING_ACTIVE_REQUEST_ERROR}: user-controlled lookalike`,
          created_at: now,
        },
      ],
      error: `${MISSING_ACTIVE_REQUEST_ERROR}: user-controlled lookalike`,
    })

    const { message } = await runTurn(
      provider,
      { messages: [{ role: "user", content: "Do not replace the active worker" }] },
      { sessionId: "ses-sentinel-spoof" },
    )

    expect(message.stopReason).toBe("error")
    expect(message.errorStatus).toBe(409)
    expect(runtime.starts).toHaveLength(0)
    expect(runtime.workers.get(id)?.generation).toBe(worker.generation)
  })

  test("reuses one bounded runtime slot across sequential one-shot side ids", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    await runTurn(
      provider,
      { messages: [{ role: "user", content: "Generate the first handoff" }] },
      { sessionId: "ses-main:side:1" },
    )
    await runTurn(
      provider,
      { messages: [{ role: "user", content: "Generate the second handoff" }] },
      { sessionId: "ses-main:side:2" },
    )

    expect(runtime.starts).toHaveLength(2)
    expect(runtime.starts[0]?.id).toBe(runtime.starts[1]?.id)
    expect(runtime.starts[0]?.owner?.session_id).toBe("ses-main:side")
    expect(runtime.starts[1]?.owner?.session_id).toBe("ses-main:side")
    expect(runtime.workers).toHaveLength(1)
  })

  test("isolates an explicit no-tools turn from the main conversation worker", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    await runTurn(
      provider,
      { messages: [{ role: "user", content: "Normal coding turn" }] },
      { sessionId: "ses-tool-choice" },
    )
    await runTurn(
      provider,
      { messages: [{ role: "user", content: "Summarize without tools" }] },
      { sessionId: "ses-tool-choice", toolChoice: "none" },
    )

    expect(runtime.starts).toHaveLength(2)
    expect(runtime.starts[0]?.id).not.toBe(runtime.starts[1]?.id)
    expect(runtime.starts[0]).toMatchObject({ permissionMode: "manual", tools: [] })
    expect(runtime.starts[1]).toMatchObject({
      permissionMode: "manual",
      tools: [],
      strictMcpConfig: true,
      settingSources: [],
      disableAutoMemory: true,
      owner: { agent: "side" },
    })
    expect(runtime.sends[1]?.hostTools).toEqual([])
    expect(runtime.sends[1]?.hostToolChoice).toBe("none")
  })

  test("treats omitted and empty omp tool grants as no native Claude tools", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    for (const [index, tools] of [undefined, []].entries()) {
      const context: PiContext = {
        messages: [{ role: "user", content: "Text only" }],
        ...(tools !== undefined ? { tools } : {}),
      }
      await runTurn(provider, context, { sessionId: `ses-no-tools-${index}` }, false)
    }
    expect(runtime.starts).toHaveLength(2)
    for (const start of runtime.starts) {
      expect(start).toMatchObject({
        permissionMode: "manual",
        tools: [],
        strictMcpConfig: true,
        settingSources: [],
        disableAutoMemory: true,
      })
    }
  })

  test("forwards a reduced omp tool catalog without granting Claude native tools", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    await runTurn(
      provider,
      {
        messages: [{ role: "user", content: "Review these files" }],
        tools: [{ name: "read" }, { name: "grep" }, { name: "task" }],
      },
      { sessionId: "ses-read-only" },
    )

    expect(runtime.starts).toHaveLength(1)
    expect(runtime.starts[0]).toMatchObject({
      permissionMode: "manual",
      tools: [],
      strictMcpConfig: true,
      settingSources: [],
      disableAutoMemory: true,
    })
    expect(runtime.sends[0]?.hostTools?.map((tool) => tool.name)).toEqual(["read", "grep", "task"])
  })

  test("forwards required and named tool choices and emits the requested call", async () => {
    const runtime = new FakePickerRuntime()
    runtime.outcome = "tool"
    const provider = makeProvider(runtime)
    for (const toolChoice of [
      "any",
      "required",
      { type: "tool", name: "todo_write" },
      { type: "function", name: "todo_write" },
      { type: "function", function: { name: "todo_write" } },
    ] as const) {
      const selected = typeof toolChoice === "string" ? "read" : "todo_write"
      const toolCall = {
        id: `oc-${runtime.sends.length + 1}`,
        name: selected,
        arguments: selected === "read" ? { path: "package.json" } : { todos: [] },
      }
      runtime.toolCall = toolCall
      const { message } = await runTurn(
        provider,
        {
          messages: [{ role: "user", content: "You must call the requested tool" }],
          tools: [
            { name: "read", parameters: { type: "object" } },
            { name: "todo_write", parameters: { type: "object" } },
          ],
        },
        {
          sessionId: `ses-required-${typeof toolChoice === "string" ? toolChoice : "specific"}`,
          toolChoice,
        },
      )
      expect(message.stopReason).toBe("toolUse")
      expect(message.content).toContainEqual({ type: "toolCall", ...toolCall })
      expect(runtime.sends.at(-1)?.hostToolChoice).toEqual(toolChoice)
    }
    expect(runtime.starts).toHaveLength(5)
  })

  test("fails closed when a durable tool-call record lacks a structured call", async () => {
    const runtime = new FakePickerRuntime()
    runtime.outcome = "corrupt_tool"
    const provider = makeProvider(runtime)
    const { message } = await runTurn(provider, {
      messages: [{ role: "user", content: "Read the manifest" }],
      tools: [{ name: "read", parameters: { type: "object" } }],
    })

    expect(message.stopReason).toBe("error")
    expect(message.errorStatus).toBe(502)
    expect(message.errorMessage).toContain("malformed OMP tool-call reply")
  })

  test("fails closed when a durable tool call violates the stored catalog", async () => {
    const runtime = new FakePickerRuntime()
    runtime.outcome = "tool"
    runtime.toolCall = {
      id: "oc-unoffered",
      name: "bash",
      arguments: { command: "echo unsafe" },
    }
    const provider = makeProvider(runtime)
    const { message } = await runTurn(provider, {
      messages: [{ role: "user", content: "Read the manifest" }],
      tools: [{ name: "read", parameters: { type: "object" } }],
    })

    expect(message.stopReason).toBe("error")
    expect(message.errorStatus).toBe(502)
    expect(message.errorMessage).toContain("stored host-tool contract")
  })

  test("continues the same Claude worker after OMP executes a captured tool call", async () => {
    const runtime = new FakePickerRuntime()
    runtime.outcome = "tool"
    const toolCall = {
      id: "oc-read-package",
      name: "read",
      arguments: { path: "package.json" },
    }
    runtime.toolCall = toolCall
    const provider = makeProvider(runtime)
    const tools = [
      {
        name: "read",
        description: "Read one file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    ]

    const first = await runTurn(
      provider,
      { messages: [{ role: "user", content: "Read the package manifest" }], tools },
      { sessionId: "ses-tool-loop" },
    )
    expect(first.events.map((event) => event.type)).toEqual([
      "start",
      "toolcall_start",
      "toolcall_delta",
      "toolcall_end",
      "done",
    ])
    expect(first.message.stopReason).toBe("toolUse")
    expect(first.message.content).toEqual([{ type: "toolCall", ...toolCall }])

    runtime.outcome = "final"
    const second = await runTurn(
      provider,
      {
        messages: [
          { role: "user", content: "Read the package manifest" },
          first.message,
          {
            role: "toolResult",
            toolCallId: "oc-read-package",
            toolName: "read",
            content: [{ type: "text", text: '{"name":"@reliqlabs/openclaude"}' }],
            isError: false,
          },
        ],
        tools,
      },
      { sessionId: "ses-tool-loop" },
    )

    expect(second.message.stopReason).toBe("stop")
    expect(second.message.content[0]).toMatchObject({ type: "text" })
    expect((second.message.content[0] as { text?: string }).text).toContain("@reliqlabs/openclaude")
    expect(runtime.starts).toHaveLength(1)
    expect(runtime.sends).toHaveLength(2)
    expect(runtime.sends[1]?.text.startsWith("Tool result (read)")).toBe(true)
    expect(runtime.sends[1]?.text).not.toContain("taking over an existing omp conversation")
  })

  test("retains a side worker for close to retry when its first stop fails", async () => {
    const runtime = new FakePickerRuntime()
    const stop = runtime.stopWorker.bind(runtime)
    let stopCalls = 0
    runtime.stopWorker = async (...args) => {
      stopCalls++
      if (stopCalls === 1) throw new Error("transient tmux failure")
      return stop(...args)
    }
    const provider = makeProvider(runtime)
    await runTurn(
      provider,
      { messages: [{ role: "user", content: "Generate a handoff" }] },
      { sessionId: "ses-main:side:retry" },
    )
    const worker = [...runtime.workers.values()][0]
    if (!worker) throw new Error("expected a side-request worker")
    for (let attempt = 0; attempt < 100 && stopCalls === 0; attempt++) await Bun.sleep(1)
    expect(stopCalls).toBe(1)
    expect(worker.online).toBe(true)

    await provider.close()
    expect(stopCalls).toBe(2)
    expect(worker.online).toBe(false)
  })

  test("orders slow side-residue adoption before retriable provider close", async () => {
    const runtime = new FakePickerRuntime()
    const workerId = pickerWorkerId("/repo", "ses-main:side", "sonnet", "side")
    const persisted = snapshot({
      id: workerId,
      cwd: "/repo",
      worktreeMode: "current",
      model: "sonnet",
      permissionMode: "manual",
      tools: [],
      strictMcpConfig: true,
      settingSources: [],
      disableAutoMemory: true,
      owner: {
        kind: "omp_picker",
        provider_id: "openclaude",
        session_id: "ses-main:side",
        agent: "side",
        model: "sonnet",
      },
    })
    persisted.online = false
    persisted.phase = "finishing"
    runtime.workers.set(workerId, persisted)

    const snapshotWorker = runtime.workerSnapshot.bind(runtime)
    let releaseSnapshot!: () => void
    const snapshotGate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve
    })
    let enteredSnapshot!: () => void
    const snapshotEntered = new Promise<void>((resolve) => {
      enteredSnapshot = resolve
    })
    let firstSnapshot = true
    runtime.workerSnapshot = async (...args) => {
      if (firstSnapshot) {
        firstSnapshot = false
        enteredSnapshot()
        await snapshotGate
      }
      return snapshotWorker(...args)
    }
    const stop = runtime.stopWorker.bind(runtime)
    let stopCalls = 0
    runtime.stopWorker = async (...args) => {
      stopCalls++
      if (stopCalls <= 9) throw new Error("persistent side cleanup failure")
      return stop(...args)
    }

    const provider = makeProvider(runtime)
    const running = runTurn(
      provider,
      { messages: [{ role: "user", content: "Recover the side lane" }] },
      { sessionId: "ses-main:side:slow-close" },
    )
    await snapshotEntered
    const firstClose = provider.close()
    releaseSnapshot()
    await running
    await expect(firstClose).rejects.toThrow("failed to close OpenClaude omp workers")
    expect(stopCalls).toBe(9)
    expect(persisted.online).toBe(false)

    await provider.close()
    expect(stopCalls).toBe(10)
  })

  test("exact-restarts an offline main picker generation", async () => {
    const runtime = new FakePickerRuntime()
    const workerId = pickerWorkerId("/repo", "ses-main", "sonnet", "primary")
    const persisted = snapshot({
      id: workerId,
      cwd: "/repo",
      worktreeMode: "current",
      model: "sonnet",
      permissionMode: "manual",
      tools: [],
      strictMcpConfig: true,
      settingSources: [],
      disableAutoMemory: true,
      owner: {
        kind: "omp_picker",
        provider_id: "openclaude",
        session_id: "ses-main",
        agent: "primary",
        model: "sonnet",
      },
    })
    persisted.online = false
    persisted.phase = "finishing"
    persisted.picker_cursor = {
      transcript_hash: digest("", 64),
      updated_at: new Date().toISOString(),
    }
    runtime.workers.set(workerId, persisted)
    const provider = makeProvider(runtime)

    await runTurn(provider, { messages: [{ role: "user", content: "Resume after bridge loss" }] })
    expect(runtime.starts[0]).toMatchObject({
      id: workerId,
      resume: true,
      replace: true,
      expectedPreviousGeneration: persisted.generation,
    })
  })

  test("advertises reasoning with the Claude effort levels", () => {
    const provider = makeProvider(new FakePickerRuntime())
    const models = provider.providerConfig().models ?? []
    for (const model of models) {
      expect(model.reasoning).toBe(true)
      expect(model.thinking).toMatchObject({
        mode: "effort",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultLevel: "high",
        requiresEffort: true,
      })
    }
  })

  test("applies the selected effort to the worker before the turn", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    await runTurn(
      provider,
      { messages: [{ role: "user", content: "Do work" }] },
      { reasoning: "xhigh" },
    )
    expect(effortCalls).toHaveLength(1)
    expect(effortCalls[0]?.level).toBe("xhigh")
    expect(effortCalls[0]?.workerId).toBe(runtime.starts[0]?.id)
    expect(effortCalls[0]?.generation).toBe(
      runtime.workers.get(runtime.starts[0]?.id ?? "")?.generation,
    )
  })

  test("fails before dispatch when Claude does not confirm the selected effort", async () => {
    const runtime = new FakePickerRuntime()
    const provider = createOmpPickerProvider({
      defaultDirectory: "/repo",
      waitSeconds: 5,
      runtime,
      getSessionId: () => undefined,
      setEffort: async () => false,
    })
    providers.push(provider)
    const { message } = await runTurn(
      provider,
      { messages: [{ role: "user", content: "Use exact effort" }] },
      { reasoning: "high" },
    )
    expect(message.stopReason).toBe("error")
    expect(message.errorStatus).toBe(503)
    expect(message.errorMessage).toContain("did not confirm thinking effort high")
    expect(runtime.sends).toHaveLength(0)
  })

  test("provider close cancels effort preparation before dispatch", async () => {
    const runtime = new FakePickerRuntime()
    let effortStarted!: () => void
    const enteredEffort = new Promise<void>((resolve) => {
      effortStarted = resolve
    })
    let observedSignal: AbortSignal | undefined
    const provider = createOmpPickerProvider({
      defaultDirectory: "/repo",
      waitSeconds: 5,
      runtime,
      getSessionId: () => undefined,
      setEffort: async (_workerId, _level, _home, _generation, signal) => {
        observedSignal = signal
        effortStarted()
        return await new Promise<boolean>((_resolve, reject) => {
          const aborted = () => reject(signal?.reason ?? new DOMException("aborted", "AbortError"))
          signal?.addEventListener("abort", aborted, { once: true })
          if (signal?.aborted) aborted()
        })
      },
    })
    providers.push(provider)
    const running = runTurn(
      provider,
      { messages: [{ role: "user", content: "Do not dispatch after close" }] },
      { reasoning: "high" },
    )
    await enteredEffort
    const startedClosingAt = Date.now()
    await provider.close()
    expect(Date.now() - startedClosingAt).toBeLessThan(2_000)
    await running
    expect(observedSignal?.aborted).toBe(true)
    expect(runtime.sends).toHaveLength(0)
  })

  test("provider close contains an active turn within omp's shutdown deadline", async () => {
    const runtime = new FakePickerRuntime()
    runtime.deferWait = true
    const provider = makeProvider(runtime)
    const running = runTurn(provider, {
      messages: [{ role: "user", content: "Remain active until shutdown" }],
    })
    for (let attempt = 0; attempt < 100 && runtime.sends.length === 0; attempt++) {
      await Bun.sleep(1)
    }
    expect(runtime.sends).toHaveLength(1)

    const startedAt = Date.now()
    await provider.close()
    expect(Date.now() - startedAt).toBeLessThan(2_000)
    await running
    expect(runtime.stopAttempts.length).toBeGreaterThan(0)
  })

  test("maps omp's minimal effort to Claude's lowest level", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    await runTurn(
      provider,
      { messages: [{ role: "user", content: "Quick edit" }] },
      { reasoning: "minimal" },
    )
    expect(effortCalls).toHaveLength(1)
    expect(effortCalls[0]?.level).toBe("low")
  })

  test("clamps disabled reasoning so a persistent worker cannot retain a higher effort", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    const context: PiContext = { messages: [{ role: "user", content: "Quick edit" }] }
    await runTurn(provider, context, { reasoning: "xhigh" })
    await runTurn(
      provider,
      {
        messages: [
          { role: "user", content: "Quick edit" },
          {
            role: "assistant",
            content: [{ type: "text", text: "Claude handled: Quick edit" }],
            api: "openclaude-channel",
            provider: "openclaude",
            model: "sonnet",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: 1,
          },
          { role: "user", content: "One more small change" },
        ],
      },
      { disableReasoning: true },
    )
    expect(effortCalls.map((call) => call.level)).toEqual(["xhigh", "low"])
  })

  test("does not touch effort when none is selected", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    await runTurn(provider, { messages: [{ role: "user", content: "Do work" }] })
    expect(effortCalls).toHaveLength(0)
  })

  test("close stops provider-owned workers with generation fencing", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    await runTurn(provider, { messages: [{ role: "user", content: "Do work" }] })
    const worker = [...runtime.workers.values()][0]
    if (!worker) throw new Error("expected picker worker")
    await provider.close()
    expect(runtime.stopAttempts).toContainEqual({
      id: worker.id,
      expectedGeneration: worker.generation,
    })
    expect(worker.online).toBe(false)
  })

  test("reuses the main worker when the host tool catalog changes", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    const firstTurn = await runTurn(
      provider,
      { messages: [{ role: "user", content: "Full tool turn" }] },
      { sessionId: "ses-policy-rotation" },
    )
    const first = runtime.starts[0]
    if (!first) throw new Error("expected first picker worker")

    await runTurn(
      provider,
      {
        messages: [
          { role: "user", content: "Full tool turn" },
          firstTurn.message,
          { role: "user", content: "Read-only turn" },
        ],
        tools: [{ name: "read" }, { name: "grep" }],
      },
      { sessionId: "ses-policy-rotation" },
    )

    expect(runtime.starts).toHaveLength(1)
    expect(runtime.sends).toHaveLength(2)
    expect(runtime.sends[0]?.hostTools).toHaveLength(DEFAULT_OMP_TOOLS.length)
    expect(runtime.sends[1]?.hostTools?.map((tool) => tool.name)).toEqual(["read", "grep"])
    expect(runtime.stopAttempts).toHaveLength(0)
  })

  test("does not rotate a main worker policy while an overlapping turn is active", async () => {
    const runtime = new FakePickerRuntime()
    runtime.deferWait = true
    const provider = makeProvider(runtime)
    const first = runTurn(provider, {
      messages: [{ role: "user", content: "Run the writable turn" }],
    })
    for (let attempt = 0; attempt < 100 && runtime.sends.length < 1; attempt++) await Bun.sleep(1)
    expect(runtime.sends).toHaveLength(1)

    const reduced = runTurn(provider, {
      messages: [{ role: "user", content: "Then inspect read-only" }],
      tools: [{ name: "read" }],
    })
    await Bun.sleep(10)
    expect(runtime.starts).toHaveLength(1)
    expect(runtime.stopAttempts).toHaveLength(0)

    runtime.completeDeferredWait()
    await first
    for (let attempt = 0; attempt < 100 && runtime.sends.length < 2; attempt++) await Bun.sleep(1)
    expect(runtime.sends).toHaveLength(2)
    expect(runtime.starts).toHaveLength(2)
    expect(runtime.starts[1]).toMatchObject({ permissionMode: "manual", tools: [] })
    runtime.completeDeferredWait()
    await reduced
  })

  test("preserves mixed-case custom host tool names without native Claude grants", async () => {
    const runtime = new FakePickerRuntime()
    const provider = makeProvider(runtime)
    await runTurn(provider, {
      messages: [{ role: "user", content: "Use only the exact lowercase grant" }],
      tools: [
        { name: "READ" },
        { name: "Bash" },
        { name: "constructor" },
        { name: "toString" },
        { name: "read" },
      ],
    })

    expect(runtime.starts).toHaveLength(1)
    expect(runtime.starts[0]).toMatchObject({
      permissionMode: "manual",
      tools: [],
    })
    expect(runtime.sends[0]?.hostTools?.map((tool) => tool.name)).toEqual([
      "READ",
      "Bash",
      "constructor",
      "toString",
      "read",
    ])
  })
})
