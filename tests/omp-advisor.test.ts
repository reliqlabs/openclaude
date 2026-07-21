import { afterEach, describe, expect, test } from "bun:test"
import {
  buildAdvisorPrompt,
  isAdvisorContext,
  isAdvisorContinuation,
  parseAdvisorReply,
} from "../src/omp/advisor.js"
import type { PiAssistantMessageEvent, PiContext } from "../src/omp/pi-types.js"
import { createOmpPickerProvider, type OmpPickerProvider } from "../src/omp/provider.js"
import { FakePickerRuntime } from "./fake-picker-runtime.js"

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

async function runAdvisor(
  provider: OmpPickerProvider,
  context: PiContext,
): Promise<PiAssistantMessageEvent[]> {
  const streamSimple = provider.providerConfig().streamSimple
  if (!streamSimple) throw new Error("no streamSimple")
  const stream = streamSimple({ id: "sonnet", provider: provider.providerId }, context, {
    sessionId: "adv-ses-1",
    cwd: "/repo",
  })
  const events: PiAssistantMessageEvent[] = []
  for await (const event of stream) events.push(event)
  return events
}

describe("omp advisor helpers", () => {
  test("detects an advisor context by the advise tool", () => {
    expect(isAdvisorContext({ messages: [], tools: [{ name: "advise" }, { name: "read" }] })).toBe(
      true,
    )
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

    // A dedicated advisor-lane worker was launched with bypass, and it received
    // the review prompt (not treated as a picker conversation turn).
    expect(runtime.starts).toHaveLength(1)
    expect(runtime.starts[0]?.owner).toMatchObject({ agent: "advisor", session_id: "adv-ses-1" })
    expect(runtime.starts[0]?.permissionMode).toBe("bypass")
    expect(runtime.sends.at(-1)?.text).toContain("The agent ran a migration")
    expect(runtime.sends.at(-1)?.text).toContain("watchful advisor")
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
})
