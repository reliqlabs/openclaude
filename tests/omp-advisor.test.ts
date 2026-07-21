import { afterEach, describe, expect, test } from "bun:test"
import {
  advisorClaudeTools,
  buildAdvisorPrompt,
  isAdvisorContext,
  isAdvisorContinuation,
  parseAdvisorReply,
} from "../src/omp/advisor.js"
import type { PiAssistantMessageEvent, PiContext } from "../src/omp/pi-types.js"
import { createOmpPickerProvider, type OmpPickerProvider } from "../src/omp/provider.js"
import { pickerWorkerId } from "../src/picker/core.js"
import { FakePickerRuntime, snapshot } from "./fake-picker-runtime.js"

const providers: OmpPickerProvider[] = []
afterEach(async () => {
  await Promise.all(providers.splice(0).map((provider) => provider.close()))
})

function advisorProvider(runtime: FakePickerRuntime): OmpPickerProvider {
  const provider = createOmpPickerProvider({
    defaultDirectory: "/repo",
    waitSeconds: 5,
    runtime,
    cancelGraceMs: 5,
    getSessionId: () => undefined,
  })
  providers.push(provider)
  return provider
}

const stockOmpAdvisorSystem = [
  "<system-conventions>RFC 2119 applies.</system-conventions>",
  "You bring a different angle, advocating for the user and for code quality & robustness.",
  "You shadow the main agent as a peer programmer:",
  "- Hold them to what the user actually asked; flag drift the moment it starts.",
  "<workflow>",
  "You receive the agent's transcript incrementally, including their thoughts.",
  "Use the tools this session grants you to verify suspicions — by default read-only lookup (`read`, `grep`, `glob`); operators may extend the grant via `WATCHDOG.yml`.",
  "Keep exploration lean; touch mutating tools when granted.",
  "</workflow>",
  "<communication>",
  "- You call `advise` to surface your commentary to the driving agent; at most one `advise` per update.",
  "- Prefer silence when the agent is on track.",
  "- When an update heading is tagged [in progress — more steps follow], withhold critique on partial work.",
  "- You are user-aligned: treat the user's stated requirements as binding.",
  "</communication>",
  "<critical>",
  "Arguments absent from the rendered transcript are UNKNOWN.",
  "</critical>",
  "<completeness>",
  "A blocker is appropriate when handing off done work that was never exercised against the user's actual ask.",
  "</completeness>",
].join("\n")

async function runAdvisor(
  provider: OmpPickerProvider,
  context: PiContext,
  signal?: AbortSignal,
): Promise<PiAssistantMessageEvent[]> {
  const streamSimple = provider.providerConfig().streamSimple
  if (!streamSimple) throw new Error("no streamSimple")
  const stream = streamSimple({ id: "sonnet", provider: provider.providerId }, context, {
    sessionId: "adv-ses-1",
    cwd: "/repo",
    ...(signal ? { signal } : {}),
  })
  const events: PiAssistantMessageEvent[] = []
  for await (const event of stream) events.push(event)
  return events
}

describe("omp advisor helpers", () => {
  test("requires both the stock advisor policy and advise tool", () => {
    expect(
      isAdvisorContext({
        messages: [],
        tools: [{ name: "advise" }, { name: "read" }],
        systemPrompt: [stockOmpAdvisorSystem],
      }),
    ).toBe(true)
    expect(isAdvisorContext({ messages: [], tools: [{ name: "advise" }] })).toBe(false)
    expect(
      isAdvisorContext({
        messages: [],
        tools: [{ name: "advise" }],
        systemPrompt: ["A main-agent extension registered a custom advise tool."],
      }),
    ).toBe(false)
    expect(isAdvisorContext({ messages: [], systemPrompt: [stockOmpAdvisorSystem] })).toBe(false)
    expect(isAdvisorContext({ messages: [], tools: [{ name: "read" }] })).toBe(false)
    expect(isAdvisorContext({ messages: [] })).toBe(false)
  })

  test("detects the post-advise continuation by a trailing tool result", () => {
    const base: PiContext = {
      tools: [{ name: "advise" }],
      messages: [{ role: "user", content: "review this" }],
    }
    expect(isAdvisorContinuation(base)).toBe(false)
    expect(
      isAdvisorContinuation({
        ...base,
        messages: [
          { role: "user", content: "review this" },
          {
            role: "toolResult",
            toolCallId: "x",
            toolName: "advise",
            content: [{ type: "text", text: "Recorded." }],
            isError: false,
          },
        ],
      }),
    ).toBe(true)
    expect(
      isAdvisorContinuation({
        ...base,
        messages: [
          ...(base.messages ?? []),
          {
            role: "toolResult",
            content: [{ type: "text", text: "file contents" }],
            toolName: "read",
            toolCallId: "call-read",
            timestamp: Date.now(),
            isError: false,
          },
        ],
      }),
    ).toBe(false)
  })

  test("builds the review prompt from the newest user batch", () => {
    const prompt = buildAdvisorPrompt({
      tools: [{ name: "advise" }],
      messages: [
        { role: "user", content: "First batch" },
        {
          role: "assistant",
          content: [{ type: "text", text: "prior" }],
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
        { role: "user", content: [{ type: "text", text: "Second batch to review" }] },
      ],
    })
    expect(prompt).toContain("Second batch to review")
    expect(prompt).not.toContain("First batch")
    expect(prompt).toContain("NO_ADVICE")
  })

  test("preserves WATCHDOG and per-advisor system instructions without the omp tool-loop prompt", () => {
    const prompt = buildAdvisorPrompt({
      tools: [{ name: "advise" }],
      systemPrompt: [
        "You shadow the main agent as a peer programmer. Call omp tools.",
        "WATCHDOG: focus on authentication boundaries.",
        "Specialization: flag unsafe migrations.",
      ],
      messages: [{ role: "user", content: "The agent changed login handling" }],
    })
    expect(prompt).toContain("WATCHDOG: focus on authentication boundaries.")
    expect(prompt).toContain("Specialization: flag unsafe migrations.")
    expect(prompt).toContain("Call omp tools")
    expect(prompt).toContain("do not call omp's advise/read/grep/glob tools")
  })

  test("preserves the stock advisor policy while replacing only its omp tool workflow", () => {
    const prompt = buildAdvisorPrompt({
      tools: [{ name: "advise" }, { name: "read" }],
      systemPrompt: [stockOmpAdvisorSystem, "WATCHDOG: verify authorization boundaries."],
      messages: [{ role: "user", content: "The agent changed authorization" }],
    })
    expect(prompt).toContain("Prefer silence when the agent is on track.")
    expect(prompt).toContain("withhold critique on partial work")
    expect(prompt).toContain("user's stated requirements as binding")
    expect(prompt).toContain("Arguments absent from the rendered transcript are UNKNOWN")
    expect(prompt).toContain("never exercised against the user's actual ask")
    expect(prompt).toContain("WATCHDOG: verify authorization boundaries.")
    expect(prompt).toContain("Use only the read-only tools available in this Claude worker")
    expect(prompt).not.toContain("operators may extend the grant via `WATCHDOG.yml`")
    expect(prompt).not.toContain("touch mutating tools")
    expect(prompt).not.toContain("You call `advise`")
  })

  test("maps only explicitly granted read-only advisor tools and rejects broader grants", () => {
    expect(
      advisorClaudeTools({
        tools: [{ name: "advise" }, { name: "glob" }, { name: "read" }],
        messages: [],
      }),
    ).toEqual(["Read", "Glob"])
    expect(() =>
      advisorClaudeTools({ tools: [{ name: "advise" }, { name: "bash" }], messages: [] }),
    ).toThrow("unsupported grant: bash")
    expect(() =>
      advisorClaudeTools({ tools: [{ name: "advise" }, { name: "constructor" }], messages: [] }),
    ).toThrow("unsupported grant: constructor")
  })

  test("returns undefined when there is nothing to review", () => {
    expect(buildAdvisorPrompt({ tools: [{ name: "advise" }], messages: [] })).toBeUndefined()
  })

  test("parses NO_ADVICE and empty as silent", () => {
    expect(parseAdvisorReply("NO_ADVICE")).toEqual({ kind: "silent" })
    expect(parseAdvisorReply("  no advice.  ")).toEqual({ kind: "silent" })
    expect(parseAdvisorReply("")).toEqual({ kind: "silent" })
  })

  test("parses a severity-tagged note", () => {
    expect(parseAdvisorReply("[blocker] The migration drops the users index")).toEqual({
      kind: "advise",
      note: "The migration drops the users index",
      severity: "blocker",
    })
    expect(parseAdvisorReply("concern: N+1 query in the loop")).toEqual({
      kind: "advise",
      note: "N+1 query in the loop",
      severity: "concern",
    })
  })

  test("parses an untagged note as a plain advise with no severity", () => {
    expect(parseAdvisorReply("Consider adding a test for the empty case")).toEqual({
      kind: "advise",
      note: "Consider adding a test for the empty case",
    })
  })
})

describe("omp advisor stream path", () => {
  const advisorContext = (extra: PiContext["messages"] = []): PiContext => ({
    tools: [{ name: "advise" }, { name: "read" }],
    systemPrompt: [stockOmpAdvisorSystem],
    messages: [{ role: "user", content: "The agent ran a migration" }, ...extra],
  })

  test("reviews via a dedicated advisor worker and synthesizes an advise tool call", async () => {
    const runtime = new FakePickerRuntime()
    const provider = advisorProvider(runtime)
    const events = await runAdvisor(provider, advisorContext())

    const terminal = events.at(-1)
    expect(terminal?.type).toBe("done")
    if (terminal?.type === "done") {
      expect(terminal.reason).toBe("toolUse")
      const call = terminal.message.content.find((block) => block.type === "toolCall")
      expect(call).toMatchObject({ type: "toolCall", name: "advise" })
    }
    expect(events.some((event) => event.type === "toolcall_end")).toBe(true)

    // A dedicated advisor-lane worker is restricted to the read-only tools omp
    // granted, and receives the review prompt outside picker admission.
    expect(runtime.starts).toHaveLength(1)
    expect(runtime.starts[0]?.owner).toMatchObject({ agent: "advisor", session_id: "adv-ses-1" })
    expect(runtime.starts[0]).toMatchObject({
      permissionMode: "plan",
      tools: ["Read"],
      strictMcpConfig: true,
      settingSources: [],
      disableAutoMemory: true,
      acceptWorkspaceTrust: true,
    })
    expect(runtime.sends.at(-1)?.text).toContain("The agent ran a migration")
    expect(runtime.sends.at(-1)?.text).toContain("watchful advisor")
  })

  test("applies the advisor's selected reasoning effort before dispatch", async () => {
    const runtime = new FakePickerRuntime()
    const efforts: string[] = []
    const provider = createOmpPickerProvider({
      defaultDirectory: "/repo",
      waitSeconds: 5,
      runtime,
      getSessionId: () => undefined,
      setEffort: async (_workerId, level) => {
        efforts.push(level)
        return true
      },
    })
    providers.push(provider)
    const streamSimple = provider.providerConfig().streamSimple
    if (!streamSimple) throw new Error("no streamSimple")
    const stream = streamSimple({ id: "sonnet", provider: provider.providerId }, advisorContext(), {
      sessionId: "adv-ses-1",
      cwd: "/repo",
      reasoning: "xhigh",
    })
    for await (const _event of stream) {
      // Drain the advisor turn.
    }
    expect(efforts).toEqual(["xhigh"])
  })

  test("does not dispatch an advisor turn with unconfirmed stale effort", async () => {
    const runtime = new FakePickerRuntime()
    const provider = createOmpPickerProvider({
      defaultDirectory: "/repo",
      waitSeconds: 5,
      runtime,
      getSessionId: () => undefined,
      setEffort: async () => false,
    })
    providers.push(provider)
    const streamSimple = provider.providerConfig().streamSimple
    if (!streamSimple) throw new Error("no streamSimple")
    const events: PiAssistantMessageEvent[] = []
    for await (const event of streamSimple(
      { id: "sonnet", provider: provider.providerId },
      advisorContext(),
      { sessionId: "adv-effort-failure", cwd: "/repo", reasoning: "high" },
    )) {
      events.push(event)
    }
    const terminal = events.at(-1)
    expect(terminal?.type).toBe("error")
    if (terminal?.type === "error") {
      expect(terminal.error.errorStatus).toBe(503)
      expect(terminal.error.errorMessage).toContain("did not confirm thinking effort high")
    }
    expect(runtime.sends).toHaveLength(0)
  })

  test("ends the post-advise continuation silently without touching a worker", async () => {
    const runtime = new FakePickerRuntime()
    const provider = advisorProvider(runtime)
    const events = await runAdvisor(
      provider,
      advisorContext([
        {
          role: "toolResult",
          toolCallId: "x",
          toolName: "advise",
          content: [{ type: "text", text: "Recorded." }],
          isError: false,
        },
      ]),
    )
    const terminal = events.at(-1)
    expect(terminal?.type).toBe("done")
    if (terminal?.type === "done") expect(terminal.reason).toBe("stop")
    expect(events.some((event) => event.type === "toolcall_end")).toBe(false)
    // No Claude turn is spent closing the advisor loop.
    expect(runtime.starts).toHaveLength(0)
    expect(runtime.sends).toHaveLength(0)
  })

  test("reports a pre-aborted advisor continuation instead of succeeding silently", async () => {
    const runtime = new FakePickerRuntime()
    const provider = advisorProvider(runtime)
    const controller = new AbortController()
    controller.abort("advisor continuation cancelled")
    const events = await runAdvisor(
      provider,
      advisorContext([
        {
          role: "toolResult",
          toolCallId: "x",
          toolName: "advise",
          content: [{ type: "text", text: "Recorded." }],
          isError: false,
        },
      ]),
      controller.signal,
    )
    const terminal = events.at(-1)
    expect(terminal?.type).toBe("error")
    if (terminal?.type === "error") expect(terminal.reason).toBe("aborted")
    expect(runtime.starts).toHaveLength(0)
  })

  test("refuses to adopt an ownerless worker with the advisor's deterministic id", async () => {
    const runtime = new FakePickerRuntime()
    const workerId = pickerWorkerId("/repo", "adv-ses-1", "sonnet", "advisor")
    const worker = snapshot({
      id: workerId,
      cwd: "/repo",
      worktreeMode: "current",
      model: "sonnet",
      permissionMode: "manual",
    })
    runtime.workers.set(workerId, worker)
    const provider = advisorProvider(runtime)

    const events = await runAdvisor(provider, advisorContext())
    const terminal = events.at(-1)
    expect(terminal?.type).toBe("error")
    if (terminal?.type === "error") {
      expect(terminal.error.errorMessage).toContain("owned by a different advisor conversation")
    }
    expect(runtime.starts).toHaveLength(0)
    expect(runtime.sends).toHaveLength(0)
    expect(runtime.stopAttempts).toHaveLength(0)
    expect(worker.online).toBe(true)
  })

  test("replaces a same-owner online worker whose launch policy is not isolated", async () => {
    const runtime = new FakePickerRuntime()
    const context = advisorContext()
    const workerId = pickerWorkerId("/repo", "adv-ses-1", "sonnet", "advisor")
    const unsafe = snapshot({
      id: workerId,
      cwd: "/repo",
      worktreeMode: "current",
      model: "sonnet",
      permissionMode: "bypass",
      owner: {
        kind: "omp_picker",
        provider_id: "openclaude",
        session_id: "adv-ses-1",
        agent: "advisor",
        model: "sonnet",
      },
    })
    runtime.workers.set(workerId, unsafe)
    const provider = advisorProvider(runtime)

    await runAdvisor(provider, context)
    expect(runtime.stopAttempts).toContainEqual({
      id: workerId,
      expectedGeneration: unsafe.generation,
    })
    expect(runtime.starts[0]).toMatchObject({
      id: workerId,
      permissionMode: "plan",
      tools: ["Read"],
      strictMcpConfig: true,
      settingSources: [],
      disableAutoMemory: true,
      resume: false,
      replace: true,
    })
  })

  test("fresh-starts a persisted advisor generation after provider crash and grant revocation", async () => {
    const runtime = new FakePickerRuntime()
    const workerId = pickerWorkerId("/repo", "adv-ses-1", "sonnet", "advisor")
    const persisted = snapshot({
      id: workerId,
      cwd: "/repo",
      worktreeMode: "current",
      model: "sonnet",
      permissionMode: "plan",
      tools: ["Read", "Grep"],
      strictMcpConfig: true,
      settingSources: [],
      disableAutoMemory: true,
      owner: {
        kind: "omp_picker",
        provider_id: "openclaude",
        session_id: "adv-ses-1",
        agent: "advisor",
        model: "sonnet",
      },
    })
    runtime.workers.set(workerId, persisted)
    const provider = advisorProvider(runtime)

    await runAdvisor(provider, advisorContext())
    expect(runtime.stopAttempts).toContainEqual({
      id: workerId,
      expectedGeneration: persisted.generation,
    })
    expect(runtime.starts[0]).toMatchObject({
      id: workerId,
      tools: ["Read"],
      resume: false,
      replace: true,
      expectedPreviousGeneration: persisted.generation,
    })
  })

  test("retains persisted advisor residue when initial cleanup exhausts retries", async () => {
    const runtime = new FakePickerRuntime()
    const workerId = pickerWorkerId("/repo", "adv-ses-1", "sonnet", "advisor")
    const persisted = snapshot({
      id: workerId,
      cwd: "/repo",
      worktreeMode: "current",
      model: "sonnet",
      permissionMode: "plan",
      tools: ["Read"],
      strictMcpConfig: true,
      settingSources: [],
      disableAutoMemory: true,
      owner: {
        kind: "omp_picker",
        provider_id: "openclaude",
        session_id: "adv-ses-1",
        agent: "advisor",
        model: "sonnet",
      },
    })
    runtime.workers.set(workerId, persisted)
    const stop = runtime.stopWorker.bind(runtime)
    let stopCalls = 0
    runtime.stopWorker = async (...args) => {
      stopCalls++
      if (stopCalls <= 3) throw new Error("persistent initial cleanup failure")
      return stop(...args)
    }
    const provider = advisorProvider(runtime)

    const events = await runAdvisor(provider, advisorContext())
    expect(events.at(-1)?.type).toBe("error")
    expect(stopCalls).toBe(3)
    expect(persisted.online).toBe(true)
    await provider.close()
    expect(stopCalls).toBe(4)
    expect(persisted.online).toBe(false)
  })

  test("retains a newly started offline advisor generation for close containment", async () => {
    const runtime = new FakePickerRuntime()
    const start = runtime.startWorker.bind(runtime)
    runtime.startWorker = async (...args) => {
      const worker = await start(...args)
      worker.online = false
      worker.phase = "offline"
      return worker
    }
    const provider = advisorProvider(runtime)

    const events = await runAdvisor(provider, advisorContext())
    expect(events.at(-1)?.type).toBe("error")
    const worker = [...runtime.workers.values()][0]
    if (!worker) throw new Error("expected an advisor worker")
    await provider.close()
    expect(runtime.stopAttempts).toContainEqual({
      id: worker.id,
      expectedGeneration: worker.generation,
    })
  })

  test("exact-restarts a tracked advisor whose Channel went offline", async () => {
    const runtime = new FakePickerRuntime()
    const provider = advisorProvider(runtime)
    await runAdvisor(provider, advisorContext([{ role: "user", content: "First review" }]))
    const worker = [...runtime.workers.values()][0]
    if (!worker) throw new Error("expected an advisor worker")
    const retiredGeneration = worker.generation
    worker.online = false
    worker.phase = "finishing"

    await runAdvisor(provider, advisorContext([{ role: "user", content: "Second review" }]))
    expect(runtime.starts.at(-1)).toMatchObject({
      id: worker.id,
      resume: true,
      replace: true,
      expectedPreviousGeneration: retiredGeneration,
    })
  })

  test("does not replace a newer advisor generation after a stale snapshot", async () => {
    const runtime = new FakePickerRuntime()
    const context = advisorContext()
    const workerId = pickerWorkerId("/repo", "adv-ses-1", "sonnet", "advisor")
    const stale = snapshot({
      id: workerId,
      cwd: "/repo",
      worktreeMode: "current",
      model: "sonnet",
      permissionMode: "bypass",
      owner: {
        kind: "omp_picker",
        provider_id: "openclaude",
        session_id: "adv-ses-1",
        agent: "advisor",
        model: "sonnet",
      },
    })
    runtime.workers.set(workerId, stale)
    const stop = runtime.stopWorker.bind(runtime)
    const replacementGeneration = crypto.randomUUID()
    runtime.stopWorker = async (...args) => {
      stale.generation = replacementGeneration
      return stop(...args)
    }
    const provider = advisorProvider(runtime)

    const events = await runAdvisor(provider, context)
    const terminal = events.at(-1)
    expect(terminal?.type).toBe("error")
    if (terminal?.type === "error") {
      expect(terminal.error.errorMessage).toContain("changed before generation")
    }
    expect(stale.generation).toBe(replacementGeneration)
    expect(stale.online).toBe(true)
    expect(runtime.starts).toHaveLength(0)
  })

  test("rotates the advisor worker when standing instructions change", async () => {
    const runtime = new FakePickerRuntime()
    const provider = advisorProvider(runtime)
    const first = {
      ...advisorContext(),
      systemPrompt: [stockOmpAdvisorSystem, "WATCHDOG: inspect authentication."],
    }
    const second = {
      ...advisorContext(),
      systemPrompt: [stockOmpAdvisorSystem, "WATCHDOG: inspect migrations."],
    }

    await runAdvisor(provider, first)
    const firstWorker = runtime.starts[0]
    const firstSnapshot = firstWorker ? runtime.workers.get(firstWorker.id) : undefined
    if (!firstWorker || !firstSnapshot) throw new Error("expected the first advisor worker")
    await runAdvisor(provider, second)

    expect(runtime.starts).toHaveLength(2)
    expect(runtime.starts[1]?.id).toBe(firstWorker.id)
    expect(runtime.stopAttempts).toContainEqual({
      id: firstWorker.id,
      expectedGeneration: firstSnapshot.generation,
    })
  })

  test("sends standing advisor policy once per persistent Claude session", async () => {
    const runtime = new FakePickerRuntime()
    const provider = advisorProvider(runtime)
    const first = advisorContext()
    first.systemPrompt = [stockOmpAdvisorSystem, "WATCHDOG: verify authorization boundaries."]
    await runAdvisor(provider, first)
    const second = advisorContext()
    second.systemPrompt = [stockOmpAdvisorSystem, "WATCHDOG: verify authorization boundaries."]
    second.messages = [{ role: "user", content: "The agent added a second migration" }]
    await runAdvisor(provider, second)

    expect(runtime.starts).toHaveLength(1)
    expect(runtime.sends).toHaveLength(2)
    expect(runtime.sends[0]?.text).toContain("Standing instructions supplied")
    expect(runtime.sends[0]?.text).toContain("WATCHDOG: verify authorization boundaries.")
    expect(runtime.sends[1]?.text).not.toContain("Standing instructions supplied")
    expect(runtime.sends[1]?.text).not.toContain("WATCHDOG: verify authorization boundaries.")
    expect(runtime.sends[1]?.text).toContain("The agent added a second migration")
  })

  test("serializes overlapping advisor turns for one conversation", async () => {
    const runtime = new FakePickerRuntime()
    runtime.deferWait = true
    const provider = advisorProvider(runtime)
    const first = runAdvisor(provider, advisorContext())
    for (let attempt = 0; attempt < 100 && runtime.sends.length < 1; attempt++) await Bun.sleep(1)
    expect(runtime.sends).toHaveLength(1)

    const second = runAdvisor(
      provider,
      advisorContext([{ role: "user", content: "The agent changed another migration" }]),
    )
    await Bun.sleep(10)
    expect(runtime.sends).toHaveLength(1)
    expect(runtime.stopAttempts).toHaveLength(0)

    runtime.completeDeferredWait()
    await first
    for (let attempt = 0; attempt < 100 && runtime.sends.length < 2; attempt++) await Bun.sleep(1)
    expect(runtime.sends).toHaveLength(2)
    runtime.completeDeferredWait()
    await second
    expect(runtime.starts).toHaveLength(1)
    expect(runtime.stopAttempts).toHaveLength(0)
  })

  test("aborts an advisor turn promptly while it is queued", async () => {
    const runtime = new FakePickerRuntime()
    runtime.deferWait = true
    const provider = advisorProvider(runtime)
    const first = runAdvisor(provider, advisorContext())
    for (let attempt = 0; attempt < 100 && runtime.sends.length < 1; attempt++) await Bun.sleep(1)
    expect(runtime.sends).toHaveLength(1)

    const controller = new AbortController()
    const second = runAdvisor(
      provider,
      advisorContext([{ role: "user", content: "Review the queued update" }]),
      controller.signal,
    )
    await Bun.sleep(10)
    controller.abort("queued advisor cancelled")
    const events = await second
    const terminal = events.at(-1)
    expect(terminal?.type).toBe("error")
    if (terminal?.type === "error") {
      expect(terminal.reason).toBe("aborted")
      expect(terminal.error.errorMessage).toBe("queued advisor cancelled")
    }
    expect(runtime.sends).toHaveLength(1)
    expect(runtime.stopAttempts).toHaveLength(0)

    runtime.completeDeferredWait()
    await first
  })

  test("an aborted advisor turn stops the exact worker generation", async () => {
    const runtime = new FakePickerRuntime()
    runtime.deferWait = true
    const provider = advisorProvider(runtime)
    const controller = new AbortController()
    const pending = runAdvisor(provider, advisorContext(), controller.signal)

    for (let attempt = 0; attempt < 100 && runtime.sends.length === 0; attempt++) {
      await Bun.sleep(5)
    }
    const worker = [...runtime.workers.values()][0]
    if (!worker) throw new Error("expected an advisor worker")
    controller.abort("advisor cancelled")

    const events = await pending
    const terminal = events.at(-1)
    expect(terminal?.type).toBe("error")
    if (terminal?.type === "error") expect(terminal.reason).toBe("aborted")
    expect(runtime.stopAttempts).toContainEqual({
      id: worker.id,
      expectedGeneration: worker.generation,
    })
    expect(worker.online).toBe(false)
  })

  test("a timed-out advisor turn stops the exact worker generation", async () => {
    const runtime = new FakePickerRuntime()
    runtime.outcome = "pending"
    const provider = advisorProvider(runtime)

    const events = await runAdvisor(provider, advisorContext())
    const worker = [...runtime.workers.values()][0]
    if (!worker) throw new Error("expected an advisor worker")
    const terminal = events.at(-1)
    expect(terminal?.type).toBe("error")
    if (terminal?.type === "error") {
      expect(terminal.error.errorMessage).toContain("did not reply")
    }
    expect(runtime.stopAttempts).toContainEqual({
      id: worker.id,
      expectedGeneration: worker.generation,
    })
    expect(worker.online).toBe(false)
  })

  test("a failed advisor reply stops the exact worker generation", async () => {
    const runtime = new FakePickerRuntime()
    runtime.outcome = "rate_limit"
    const provider = advisorProvider(runtime)

    const events = await runAdvisor(provider, advisorContext())
    const worker = [...runtime.workers.values()][0]
    if (!worker) throw new Error("expected an advisor worker")
    const terminal = events.at(-1)
    expect(terminal?.type).toBe("error")
    if (terminal?.type === "error") expect(terminal.error.errorMessage).toContain("rate limit")
    expect(runtime.stopAttempts).toContainEqual({
      id: worker.id,
      expectedGeneration: worker.generation,
    })
    expect(worker.online).toBe(false)
  })

  test("stops the advisor worker on close", async () => {
    const runtime = new FakePickerRuntime()
    const provider = advisorProvider(runtime)
    await runAdvisor(provider, advisorContext())
    const worker = [...runtime.workers.values()][0]
    if (!worker) throw new Error("expected an advisor worker")
    await provider.close()
    expect(runtime.stopAttempts).toContainEqual({
      id: worker.id,
      expectedGeneration: worker.generation,
    })
    expect(worker.online).toBe(false)
  })

  test("retries transient advisor stop failures during close", async () => {
    const runtime = new FakePickerRuntime()
    const provider = advisorProvider(runtime)
    await runAdvisor(provider, advisorContext())
    const worker = [...runtime.workers.values()][0]
    if (!worker) throw new Error("expected an advisor worker")

    const stop = runtime.stopWorker.bind(runtime)
    let stopCalls = 0
    runtime.stopWorker = async (...args) => {
      stopCalls++
      if (stopCalls < 3) throw new Error("transient tmux failure")
      return stop(...args)
    }

    await provider.close()
    expect(stopCalls).toBe(3)
    expect(worker.online).toBe(false)
  })

  test("reports persistent advisor cleanup failure and permits a later retry", async () => {
    const runtime = new FakePickerRuntime()
    const provider = advisorProvider(runtime)
    await runAdvisor(provider, advisorContext())
    const worker = [...runtime.workers.values()][0]
    if (!worker) throw new Error("expected an advisor worker")

    const stop = runtime.stopWorker.bind(runtime)
    let stopCalls = 0
    runtime.stopWorker = async (...args) => {
      stopCalls++
      if (stopCalls <= 3) throw new Error("persistent tmux failure")
      return stop(...args)
    }

    await expect(provider.close()).rejects.toThrow("failed to close OpenClaude omp workers")
    expect(stopCalls).toBe(3)
    expect(worker.online).toBe(true)

    await provider.close()
    expect(stopCalls).toBe(4)
    expect(worker.online).toBe(false)
  })

  test("close cancels an advisor worker still starting and waits for fenced cleanup", async () => {
    const runtime = new FakePickerRuntime()
    runtime.deferStart = true
    const provider = advisorProvider(runtime)
    const pending = runAdvisor(provider, advisorContext())

    for (let attempt = 0; attempt < 100 && runtime.starts.length === 0; attempt++) {
      await Bun.sleep(5)
    }
    const worker = [...runtime.workers.values()][0]
    if (!worker) throw new Error("expected a starting advisor worker")

    const startedClosingAt = Date.now()
    await provider.close()
    await pending

    expect(Date.now() - startedClosingAt).toBeLessThan(2_000)
    expect(runtime.stopAttempts).toContainEqual({
      id: worker.id,
      expectedGeneration: worker.generation,
    })
    expect(worker.online).toBe(false)
  })
})
