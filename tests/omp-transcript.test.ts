import { describe, expect, test } from "bun:test"
import type { PiAssistantMessage, PiContext, PiMessage } from "../src/omp/pi-types.js"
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
    ).toThrow("newest omp message must be a user or developer turn")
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
    expect(turn.transcript).toContain("Assistant: Running now\n[ran tool bash]")
    expect(turn.transcript).not.toContain("internal reasoning")
    expect(turn.transcript).toContain(`Tool result (bash): ${"x".repeat(400)}…`)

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

  test("excludes the omp system prompt from every canonical value", () => {
    const bare = extractOmpTurn(context([{ role: "user", content: "Prompt" }]))
    const withSystem = extractOmpTurn(
      context(
        [{ role: "user", content: "Prompt" }],
        ["omp system prompt that changes per release"],
      ),
    )
    expect(withSystem.prefixHash).toBe(bare.prefixHash)
    expect(withSystem.messageKey).toBe(bare.messageKey)
    expect(withSystem.bootstrap).toBe(bare.bootstrap)
  })
})
