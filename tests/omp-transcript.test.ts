import { describe, expect, test } from "bun:test"
import type { PiAssistantMessage, PiContext, PiMessage } from "../src/omp/pi-types.js"
import { canonicalToolCallEntry } from "../src/omp/tool-protocol.js"
import { extractOmpTurn } from "../src/omp/transcript.js"
import { digest } from "../src/picker/core.js"

function assistant(content: PiAssistantMessage["content"]): PiAssistantMessage {
  return {
    role: "assistant",
    content,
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
}

function context(messages: PiMessage[], systemPrompt?: string[]): PiContext {
  return { ...(systemPrompt ? { systemPrompt } : {}), messages }
}

const ompHarnessPrompt = [
  "<system-conventions>omp wire conventions</system-conventions>",
  "ROLE\n==============",
  "You are operating in the Oh My Pi coding harness.",
  "RUNTIME\n==============",
  "<generic-rules>Always run the repository checks.</generic-rules>",
  "<domain-rules>TypeScript files must remain strict.</domain-rules>",
  "# Tool Inventory\n- `omp_read`\n- `omp_task`",
  "TOOL POLICY\n==============\nUse omp tools for every operation.",
  "EXECUTION WORKFLOW\n==============\nCall omp_read before editing.",
  "DELIVERY CONTRACT\n==============\n<yielding>Finish the task.</yielding>",
  "<critical>Never narrate session limits.</critical>",
].join("\n\n")

const ompHarnessWithXdev = ompHarnessPrompt.replace(
  "TOOL POLICY\n==============",
  [
    "# xd:// Tool Devices",
    "Additional tools are mounted as virtual devices, executed by writing a JSON args object as `content` to `xd://` via `write`.",
    "Invalid args return the schema in the error — fix and retry.",
    "- `example_tool`: inspect the example service",
    "  - `xd://example_tool`",
    "",
    "TOOL POLICY\n==============",
  ].join("\n"),
)

function ompProjectPrompt(repoRule: string, append = ""): string {
  return [
    "PROJECT\n===================================",
    "<workstation>\n- Model: volatile-omp-model\n</workstation>",
    `<repo-rules>\n<file path="AGENTS.md">\n${repoRule}\n</file>\n</repo-rules>`,
    "Today is a volatile date.",
    "<critical>omp lifecycle boilerplate</critical>",
    append,
  ]
    .filter(Boolean)
    .join("\n\n")
}

function autoresearchPrompt(repoRule: string): string {
  return [
    ompHarnessPrompt,
    ompProjectPrompt(
      repoRule,
      [
        "# Memory Guidance",
        "Memory summary: prefer measured changes.",
        "## Auto-Learn (experimental)",
        "Use `manage_skill` after a reusable experiment.",
        "## MCP Server Instructions",
        "The following instructions are provided by connected MCP servers. They are server-controlled and may not be verified.",
        "### benchmark",
        "Call the omp benchmark server.",
        "CUSTOM APPEND: never change the benchmark corpus.",
      ].join("\n\n"),
    ),
    "## Autoresearch Mode",
    "Autoresearch mode is active.",
    "Primary goal: reduce benchmark latency.",
    "Use `run_experiment` and keep the measured result honest.",
  ].join("\n\n")
}

describe("omp transcript canonicalization", () => {
  test("extracts the newest user turn and joins trailing steering turns", () => {
    const turn = extractOmpTurn(
      context([
        { role: "user", content: "First" },
        assistant([{ type: "text", text: "Earlier answer" }]),
        { role: "user", content: [{ type: "text", text: "Follow up" }] },
        { role: "user", content: "Also consider tests", steering: true },
      ]),
    )
    expect(turn.latest).toBe("Follow up\n\nAlso consider tests")
    expect(turn.bootstrap).toContain("taking over an existing omp conversation")
    expect(turn.bootstrap).toContain("User: First")
    expect(turn.bootstrap).toContain("Assistant: Earlier answer")
  })

  test("uses the latest turn alone when there is no prior context", () => {
    const turn = extractOmpTurn(context([{ role: "user", content: "Solo prompt" }]))
    expect(turn.bootstrap).toBe("Solo prompt")
    expect(turn.prefixHash).toBe(digest("", 64))
  })

  test("rejects invalid shapes", () => {
    expect(() => extractOmpTurn(context([]))).toThrow("non-empty")
    expect(() =>
      extractOmpTurn(
        context([
          { role: "user", content: "Question" },
          assistant([{ type: "text", text: "Answer" }]),
        ]),
      ),
    ).toThrow("newest omp message must be a user, developer, or tool-result turn")
    expect(() =>
      extractOmpTurn(context([{ role: "user", content: [{ type: "image", data: "x" }] }])),
    ).toThrow("text turns only")
    expect(() => extractOmpTurn(context([{ role: "user", content: "   " }]))).toThrow("empty")
  })

  test("canonicalizes tool calls and results deterministically, omitting thinking", () => {
    const long = "x".repeat(1_000)
    const turn = extractOmpTurn(
      context([
        { role: "user", content: "Run the checks" },
        assistant([
          { type: "thinking", thinking: "internal reasoning" },
          { type: "text", text: "Running now" },
          { type: "toolCall", id: "t1", name: "bash", arguments: { cmd: "bun test" } },
        ]),
        {
          role: "toolResult",
          toolCallId: "t1",
          toolName: "bash",
          content: [{ type: "text", text: long }],
          isError: false,
        },
        { role: "user", content: "Summarize" },
      ]),
    )
    expect(turn.transcript).toMatch(/Assistant: Running now\n\[ran tool bash args=[a-f0-9]{16}\]/)
    expect(turn.transcript).not.toContain("internal reasoning")
    expect(turn.transcript).toContain(`Tool result (bash): ${long}`)

    const retry = extractOmpTurn(
      context([
        { role: "user", content: "Run the checks" },
        assistant([
          { type: "thinking", thinking: "different reasoning on retry" },
          { type: "text", text: "Running now" },
          { type: "toolCall", id: "t1", name: "bash", arguments: { cmd: "bun test" } },
        ]),
        {
          role: "toolResult",
          toolCallId: "t1",
          toolName: "bash",
          content: [{ type: "text", text: long }],
          isError: false,
        },
        { role: "user", content: "Summarize" },
      ]),
    )
    expect(retry.prefixHash).toBe(turn.prefixHash)
    expect(retry.messageKey).toBe(turn.messageKey)
  })

  test("tool arguments, full results, and content order participate in history identity", () => {
    const makeTurn = (command: string, suffix: string, toolBeforeTail: boolean) =>
      extractOmpTurn(
        context([
          { role: "user", content: "Run a branch-specific command" },
          assistant(
            toolBeforeTail
              ? [
                  { type: "text", text: "Before" },
                  { type: "toolCall", id: "t1", name: "bash", arguments: { command } },
                  { type: "text", text: "After" },
                ]
              : [
                  { type: "text", text: "Before" },
                  { type: "text", text: "After" },
                  { type: "toolCall", id: "t1", name: "bash", arguments: { command } },
                ],
          ),
          {
            role: "toolResult",
            toolCallId: "t1",
            toolName: "bash",
            content: [{ type: "text", text: `${"same".repeat(125)}${suffix}` }],
            isError: false,
          },
          { role: "user", content: "Continue" },
        ]),
      )

    const original = makeTurn("bun test a", "A", true)
    expect(makeTurn("bun test b", "A", true).prefixHash).not.toBe(original.prefixHash)
    expect(makeTurn("bun test a", "B", true).prefixHash).not.toBe(original.prefixHash)
    expect(makeTurn("bun test a", "A", false).prefixHash).not.toBe(original.prefixHash)
  })

  test("prefix hash matches the picker core commit hash for the next turn", () => {
    const first = extractOmpTurn(context([{ role: "user", content: "First turn" }]))
    const reply = "Claude handled: First turn"
    // The core commits digest(`${transcript}\n\nAssistant: ${text}`) after a
    // completed turn; the next request's prefixHash must land on that value or
    // every turn would trigger a divergence reset.
    const committed = digest(`${first.transcript}\n\nAssistant: ${reply}`, 64)

    const second = extractOmpTurn(
      context([
        { role: "user", content: "First turn" },
        assistant([{ type: "text", text: reply }]),
        { role: "user", content: "Second turn" },
      ]),
    )
    expect(second.prefixHash).toBe(committed)
  })

  test("accepts tool-result continuations and matches the tool-call cursor entry", () => {
    const first = extractOmpTurn(context([{ role: "user", content: "Read the manifest" }]))
    const call = { id: "oc-call-1", name: "read", arguments: { path: "package.json" } }
    const result = `${"x".repeat(20_000)}END_OF_IMMEDIATE_RESULT`
    const committed = digest(
      `${first.transcript}\n\nAssistant: ${canonicalToolCallEntry(call)}`,
      64,
    )
    const continuation = extractOmpTurn(
      context([
        { role: "user", content: "Read the manifest" },
        assistant([{ type: "toolCall", ...call }]),
        {
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text", text: result }],
          isError: false,
        },
      ]),
    )
    expect(continuation.prefixHash).toBe(committed)
    expect(continuation.latest).toContain("Tool result (read)")
    expect(continuation.latest).toContain("END_OF_IMMEDIATE_RESULT")
    expect(continuation.transcript).toContain(`${"x".repeat(8_000)}…`)
    expect(continuation.transcript).not.toContain("END_OF_IMMEDIATE_RESULT")
  })

  test("budgets historical tool-result previews toward the newest results", () => {
    const messages: PiMessage[] = [{ role: "user", content: "Run ten checks" }]
    for (let index = 0; index < 10; index++) {
      messages.push(
        assistant([
          {
            type: "toolCall",
            id: `call-${index}`,
            name: `check-${index}`,
            arguments: { index },
          },
        ]),
        {
          role: "toolResult",
          toolCallId: `call-${index}`,
          toolName: `check-${index}`,
          content: [{ type: "text", text: `RESULT_${index}:`.padEnd(8_000, String(index)) }],
          isError: false,
        },
      )
    }
    messages.push({ role: "user", content: "Summarize the checks" })

    const turn = extractOmpTurn(context(messages))
    expect(turn.transcript).not.toContain("RESULT_0:")
    expect(turn.transcript).not.toContain("RESULT_1:")
    expect(turn.transcript).toContain("RESULT_2:")
    expect(turn.transcript).toContain("RESULT_9:")
    expect(turn.transcript.match(/\[content omitted from older history\]/g)).toHaveLength(2)
  })

  test("history changes rotate the message key and prefix hash", () => {
    const original = extractOmpTurn(
      context([
        { role: "user", content: "Original history" },
        assistant([{ type: "text", text: "Original answer" }]),
        { role: "user", content: "Same latest turn" },
      ]),
    )
    const changed = extractOmpTurn(
      context([
        { role: "user", content: "Changed history" },
        assistant([{ type: "text", text: "Changed answer" }]),
        { role: "user", content: "Same latest turn" },
      ]),
    )
    expect(changed.prefixHash).not.toBe(original.prefixHash)
    expect(changed.messageKey).not.toBe(original.messageKey)
  })

  test("accepts a trailing developer file-mention after the user turn and folds it into the prompt", () => {
    const turn = extractOmpTurn(
      context([
        { role: "user", content: "@notes.md explain this" },
        { role: "developer", content: '<file path="notes.md">contents</file>' },
      ]),
    )
    expect(turn.latest).toBe(
      '@notes.md explain this\n\nomp developer instruction: <file path="notes.md">contents</file>',
    )
    // The whole trailing user+developer run is the incremental turn, so the
    // prefix is empty and no worker replacement is forced.
    expect(turn.prefixHash).toBe(digest("", 64))
  })

  test("binds historical non-text blocks into transcript identity", () => {
    const branched = (imageData: string) =>
      extractOmpTurn(
        context([
          {
            role: "user",
            content: [
              { type: "text", text: "Inspect this" },
              { type: "image", data: imageData },
            ],
          },
          assistant([
            { type: "text", text: "Inspecting" },
            { type: "image", data: `assistant-${imageData}` },
            { type: "toolCall", id: "t-image", name: "read", arguments: { path: "a.png" } },
          ]),
          {
            role: "toolResult",
            toolCallId: "t-image",
            toolName: "read",
            content: [
              { type: "text", text: "binary image" },
              { type: "image", data: `result-${imageData}` },
            ],
            isError: false,
          },
          { role: "user", content: "Continue" },
        ]),
      )
    const first = branched("branch-a")
    const second = branched("branch-b")
    expect(first.prefixHash).not.toBe(second.prefixHash)
    expect(first.bootstrap).toContain("user block image digest=")
    expect(first.bootstrap).toContain("assistant block image digest=")
    expect(first.bootstrap).toContain("tool result block image digest=")
    expect(first.bootstrap).not.toContain("branch-a")
  })

  test("accepts a pure-developer continuation turn with no trailing user message", () => {
    const turn = extractOmpTurn(
      context([
        { role: "user", content: "First" },
        assistant([{ type: "text", text: "Answer" }]),
        { role: "developer", content: "ttsr: keep going" },
      ]),
    )
    expect(turn.latest).toBe("omp developer instruction: ttsr: keep going")
    // Prefix is the prior user+assistant, matching the committed cursor hash.
    expect(turn.prefixHash).toBe(digest("User: First\n\nAssistant: Answer", 64))
  })

  test("a developer message injected before the next user turn stays out of the prefix", () => {
    const first = extractOmpTurn(context([{ role: "user", content: "First turn" }]))
    const reply = "Claude handled: First turn"
    const committed = digest(`${first.transcript}\n\nAssistant: ${reply}`, 64)
    const second = extractOmpTurn(
      context([
        { role: "user", content: "First turn" },
        assistant([{ type: "text", text: reply }]),
        { role: "user", content: "Second turn" },
        { role: "developer", content: "xdev: mount notice" },
      ]),
    )
    expect(second.prefixHash).toBe(committed)
  })

  test("a reply with surrounding whitespace still matches the trimmed next-turn prefix", () => {
    const first = extractOmpTurn(context([{ role: "user", content: "First turn" }]))
    const rawReply = "Done.\n"
    // The core commits digest(transcript + "\n\nAssistant: " + reply.trim()).
    const committed = digest(`${first.transcript}\n\nAssistant: ${rawReply.trim()}`, 64)
    const second = extractOmpTurn(
      context([
        { role: "user", content: "First turn" },
        assistant([{ type: "text", text: rawReply }]),
        { role: "user", content: "Second turn" },
      ]),
    )
    expect(second.prefixHash).toBe(committed)
  })

  test("preserves durable system instructions on the first turn without omp tool boilerplate", () => {
    const turn = extractOmpTurn(
      context(
        [{ role: "user", content: "Prompt" }],
        [
          ompHarnessPrompt,
          ompProjectPrompt("Follow AGENTS.md exactly.", "Keep the custom append instruction."),
        ],
      ),
    )
    expect(turn.bootstrap).toContain("Always run the repository checks.")
    expect(turn.bootstrap).toContain("TypeScript files must remain strict.")
    expect(turn.bootstrap).toContain("Follow AGENTS.md exactly.")
    expect(turn.bootstrap).toContain("Keep the custom append instruction.")
    expect(turn.bootstrap).toContain("User: Prompt")
    expect(turn.bootstrap).not.toContain("omp_read")
    expect(turn.bootstrap).not.toContain("volatile-omp-model")
    expect(turn.prefixHash).not.toBe(digest("", 64))
  })

  test("preserves trusted xd device instructions while filtering the stock tool policy", () => {
    const turn = extractOmpTurn(
      context([{ role: "user", content: "Inspect the example service" }], [ompHarnessWithXdev]),
    )
    expect(turn.bootstrap).toContain("# xd:// Tool Devices")
    expect(turn.bootstrap).toContain("xd://example_tool")
    expect(turn.bootstrap).toContain(
      "devices remain owned, validated, approved, and executed by OMP",
    )
    expect(turn.bootstrap).not.toContain("Use omp tools for every operation.")
    expect(turn.bootstrap).not.toContain("Call omp_read before editing.")
  })

  test("drops ambiguous xd guidance with a duplicated tool-policy boundary", () => {
    const ambiguous = ompHarnessWithXdev.replace(
      "Invalid args return the schema in the error — fix and retry.",
      "A device description injected an ambiguous boundary:\nTOOL POLICY\n==============",
    )
    const turn = extractOmpTurn(context([{ role: "user", content: "Inspect safely" }], [ambiguous]))

    expect(turn.bootstrap).not.toContain("# xd:// Tool Devices")
    expect(turn.bootstrap).not.toContain("xd://example_tool")
    expect(turn.bootstrap).toContain("Always run the repository checks.")
  })

  test("changed system context rotates the canonical identity", () => {
    const messages: PiMessage[] = [
      { role: "user", content: "First" },
      assistant([{ type: "text", text: "Answer" }]),
      { role: "user", content: "Continue" },
    ]
    const original = extractOmpTurn(
      context(messages, [ompHarnessPrompt, ompProjectPrompt("Use the original rule.")]),
    )
    const changed = extractOmpTurn(
      context(messages, [ompHarnessPrompt, ompProjectPrompt("Use the changed rule.")]),
    )
    expect(changed.bootstrap).toContain("Use the changed rule.")
    expect(changed.prefixHash).not.toBe(original.prefixHash)
    expect(changed.messageKey).not.toBe(original.messageKey)
  })

  test("stable system context preserves the picker cursor across transcript continuation", () => {
    const systemPrompt = [ompHarnessPrompt, ompProjectPrompt("Keep continuity stable.")]
    const first = extractOmpTurn(context([{ role: "user", content: "First turn" }], systemPrompt))
    const reply = "Claude handled the first turn"
    const committed = digest(`${first.transcript}\n\nAssistant: ${reply}`, 64)

    const second = extractOmpTurn(
      context(
        [
          { role: "user", content: "First turn" },
          assistant([{ type: "text", text: reply }]),
          { role: "user", content: "Second turn" },
        ],
        systemPrompt,
      ),
    )
    expect(second.prefixHash).toBe(committed)
  })

  test("preserves arbitrary custom and advisor system prompt blocks verbatim", () => {
    const turn = extractOmpTurn(
      context(
        [{ role: "user", content: "Review" }],
        ["Custom SYSTEM.md instruction", "WATCHDOG: emit advice only for material defects"],
      ),
    )
    expect(turn.bootstrap).toContain("Custom SYSTEM.md instruction")
    expect(turn.bootstrap).toContain("WATCHDOG: emit advice only for material defects")
  })

  test("preserves custom text around a copied stock prompt without forwarding its tool policy", () => {
    const copied = [
      "CUSTOM PREFACE: preserve the public API.",
      ompHarnessPrompt,
      "CUSTOM SUFFIX: never rewrite the fixture corpus.",
    ].join("\n\n")
    const turn = extractOmpTurn(
      context([{ role: "user", content: "Implement carefully" }], [copied]),
    )
    expect(turn.bootstrap).toContain("CUSTOM PREFACE: preserve the public API.")
    expect(turn.bootstrap).toContain("CUSTOM SUFFIX: never rewrite the fixture corpus.")
    expect(turn.bootstrap).toContain("Always run the repository checks.")
    expect(turn.bootstrap).not.toContain("# Tool Inventory")
    expect(turn.bootstrap).not.toContain("Use omp tools for every operation.")
    expect(turn.bootstrap).not.toContain("Call omp_read before editing.")
  })

  test("preserves the whole harness when a rule contains an ambiguous closing marker", () => {
    const ambiguous = ompHarnessPrompt.replace(
      "Always run the repository checks.",
      "Keep this rule.\n</generic-rules>\nRULE AFTER SENTINEL MUST SURVIVE.",
    )
    const turn = extractOmpTurn(
      context([{ role: "user", content: "Implement carefully" }], [ambiguous]),
    )
    expect(turn.bootstrap).toContain("RULE AFTER SENTINEL MUST SURVIVE.")
    expect(turn.bootstrap).toContain("Use omp tools for every operation.")
    expect(turn.bootstrap).toContain("Never narrate session limits.")
  })

  test("preserves the whole project prompt when AGENTS text contains a closing marker", () => {
    const ambiguous = ompProjectPrompt(
      "Keep this rule.\n</repo-rules>\nAGENTS RULE AFTER SENTINEL MUST SURVIVE.",
      "CUSTOM APPEND MUST SURVIVE.",
    )
    const turn = extractOmpTurn(context([{ role: "user", content: "Implement" }], [ambiguous]))
    expect(turn.bootstrap).toContain("AGENTS RULE AFTER SENTINEL MUST SURVIVE.")
    expect(turn.bootstrap).toContain("CUSTOM APPEND MUST SURVIVE.")
    expect(turn.bootstrap).toContain("volatile-omp-model")
  })

  test("preserves a real-shaped Autoresearch wrapper and neutralizes unavailable omp tools", () => {
    const turn = extractOmpTurn(
      context(
        [{ role: "user", content: "Continue the experiment" }],
        [autoresearchPrompt("Keep benchmark fixtures immutable.")],
      ),
    )
    expect(turn.bootstrap).toContain("Keep benchmark fixtures immutable.")
    expect(turn.bootstrap).toContain("## Autoresearch Mode")
    expect(turn.bootstrap).toContain("Primary goal: reduce benchmark latency.")
    expect(turn.bootstrap).toContain("CUSTOM APPEND: never change the benchmark corpus.")
    expect(turn.bootstrap).toContain("OMP Memory Context")
    expect(turn.bootstrap).toContain("OMP Auto-Learn Guidance")
    expect(turn.bootstrap).toContain("OMP MCP Server Instructions")
    expect(turn.bootstrap).toContain(
      "host facilities are callable only when their exact tool is listed",
    )
    expect(turn.bootstrap).not.toContain("volatile-omp-model")
  })
})
