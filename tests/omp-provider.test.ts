import { afterEach, describe, expect, test } from "bun:test"
import type { ClaudeEffort } from "../src/manager.js"
import type { PiAssistantMessage, PiAssistantMessageEvent, PiContext } from "../src/omp/pi-types.js"
import { createOmpPickerProvider, type OmpPickerProvider } from "../src/omp/provider.js"
import { FakePickerRuntime } from "./fake-picker-runtime.js"

const providers: OmpPickerProvider[] = []
afterEach(async () => {
  await Promise.all(providers.splice(0).map((provider) => provider.close()))
})

const effortCalls: Array<{ workerId: string; level: ClaudeEffort }> = []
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
    setEffort: async (workerId, level) => {
      effortCalls.push({ workerId, level })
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
): Promise<{ events: PiAssistantMessageEvent[]; message: PiAssistantMessage }> {
  const streamSimple = provider.providerConfig().streamSimple
  if (!streamSimple) throw new Error("provider config lacks streamSimple")
  const stream = streamSimple({ id: "sonnet", provider: provider.providerId }, context, {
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
  test("streams a full turn from a dedicated bypass worker with usage", async () => {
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
      permissionMode: "bypass",
      owner: {
        kind: "omp_picker",
        provider_id: provider.providerId,
        session_id: "ses-main",
        model: "sonnet",
      },
    })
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
    expect(runtime.sends.at(-1)?.text).toBe("Second turn")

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
    if (terminal?.type === "error") expect(terminal.reason).toBe("aborted")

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

  test("advertises reasoning with the Claude effort levels", () => {
    const provider = makeProvider(new FakePickerRuntime())
    const models = provider.providerConfig().models ?? []
    for (const model of models) {
      expect(model.reasoning).toBe(true)
      expect(model.thinking).toMatchObject({
        mode: "effort",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        defaultLevel: "high",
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
})
