import { digest, PickerError } from "../picker/core.js"
import type { PiContext, PiMessage, PiTextContent, PiUserContent } from "./pi-types.js"
import { canonicalToolCallEntry, canonicalToolJson } from "./tool-protocol.js"

const TOOL_RESULT_PREVIEW_BYTES = 8_000
const TOOL_RESULT_TOTAL_PREVIEW_BYTES = 64_000
const utf8 = new TextEncoder()
const OMP_PROJECT_PROMPT_HEADER = "PROJECT\n==================================="
const OMP_HARNESS_ANCHORS = [
  "<system-conventions>",
  "ROLE\n==============",
  "RUNTIME\n==============",
  "TOOL POLICY\n==============",
  "EXECUTION WORKFLOW\n==============",
  "DELIVERY CONTRACT\n==============",
  "</yielding>",
] as const
const OMP_DURABLE_RULE_SECTIONS = ["generic-rules", "domain-rules"] as const
const OMP_DURABLE_PROJECT_SECTIONS = ["repo-rules", "dir-context"] as const
const OMP_AUTORESEARCH_HEADER = "## Autoresearch Mode"
const OMP_XDEV_HEADER = "# xd:// Tool Devices"
const OMP_TOOL_POLICY_HEADER = "TOOL POLICY\n=============="
const OMP_APPEND_ADAPTER_NOTE =
  "OpenClaude adapter note: the following tail was rendered by omp. Preserve its facts and user-authored constraints. Internal URLs are not resolved inside this Claude worker; host facilities are callable only when their exact tool is listed in the current OpenClaude OMP tool catalog."
const OMP_XDEV_ADAPTER_NOTE =
  "OpenClaude adapter note: xd:// devices remain owned, validated, approved, and executed by OMP. Access one only by requesting the offered OMP write tool with its documented xd:// path."

export interface OmpTurn {
  latest: string
  bootstrap: string
  transcript: string
  prefixHash: string
  messageKey: string
}

function userText(content: PiUserContent): { text: string; unsupported: string[] } {
  if (typeof content === "string") return { text: content, unsupported: [] }
  const text: string[] = []
  const unsupported: string[] = []
  for (const part of content) {
    if (!part || typeof part !== "object") continue
    if (part.type === "text" && typeof (part as PiTextContent).text === "string") {
      text.push((part as PiTextContent).text)
    } else {
      unsupported.push(String(part.type))
    }
  }
  return { text: text.join("\n"), unsupported }
}

function blockType(block: object): string {
  const type = (block as { type?: unknown }).type
  return typeof type === "string" && type ? type : "unknown"
}

function blockPlaceholder(scope: string, block: object): string {
  return `[${scope} ${blockType(block)} digest=${digest(canonicalToolJson(block), 16)}]`
}

function historicalUserEntry(content: PiUserContent, scope: "user" | "developer"): string {
  if (typeof content === "string") return content.trim()
  return content
    .flatMap((part) => {
      if (!part || typeof part !== "object") return []
      if (part.type === "text" && typeof (part as PiTextContent).text === "string") {
        const text = (part as PiTextContent).text.trim()
        return text ? [text] : []
      }
      return [blockPlaceholder(`${scope} block`, part)]
    })
    .join("\n")
}

function assistantEntry(message: Extract<PiMessage, { role: "assistant" }>): string | undefined {
  if (!Array.isArray(message.content)) return undefined
  const lines: string[] = []
  for (const block of message.content) {
    if (!block || typeof block !== "object") continue
    if (block.type === "text" && typeof (block as PiTextContent).text === "string") {
      const text = (block as PiTextContent).text.trim()
      if (text) lines.push(text)
    } else if (
      block.type === "toolCall" &&
      typeof (block as { name?: unknown }).name === "string"
    ) {
      const tool = block as { id?: unknown; name: string; arguments?: unknown }
      // Preserve content-block ordering and bind history identity to the full
      // canonical arguments without forwarding an unbounded payload.
      lines.push(
        canonicalToolCallEntry({
          id: typeof tool.id === "string" ? tool.id : "",
          name: tool.name,
          arguments: (tool.arguments ?? {}) as Record<string, unknown>,
        }),
      )
    } else if (block.type !== "thinking" && block.type !== "redactedThinking") {
      // Omp history may carry images or provider-specific blocks even though
      // this text-only adapter cannot forward them. Bind the cursor identity
      // to their full canonical content so a changed branch cannot reuse stale
      // Claude context. Thinking stays omitted because the picker commits only
      // the visible assistant reply and must match it on the next turn.
      lines.push(blockPlaceholder("assistant block", block))
    }
  }
  const joined = lines.join("\n")
  return joined ? joined : undefined
}

interface RenderedToolResultEntry {
  text: string
  previewedBytes: number
}

function utf8Prefix(value: string, maxBytes: number): { text: string; bytes: number } {
  let bytes = 0
  let end = 0
  for (const character of value) {
    const size = utf8.encode(character).byteLength
    if (bytes + size > maxBytes) break
    bytes += size
    end += character.length
  }
  return { text: value.slice(0, end), bytes }
}

function toolResultEntry(
  message: Extract<PiMessage, { role: "toolResult" }>,
  previewBytes?: number,
): RenderedToolResultEntry {
  const blocks = Array.isArray(message.content) ? message.content : []
  const rendered = blocks
    .flatMap((block) => {
      if (!block || typeof block !== "object") return []
      if (block.type === "text" && typeof (block as PiTextContent).text === "string") {
        return [(block as PiTextContent).text]
      }
      return [blockPlaceholder("tool result block", block)]
    })
    .join("\n")
    .trim()
  const text = blocks
    .filter(
      (block): block is PiTextContent =>
        Boolean(block) &&
        block.type === "text" &&
        typeof (block as PiTextContent).text === "string",
    )
    .map((block) => block.text)
    .join("\n")
    .trim()
  const label = message.isError ? "Tool error" : "Tool result"
  const name = typeof message.toolName === "string" ? message.toolName : "unknown"
  if (!rendered) return { text: `${label} (${name})`, previewedBytes: 0 }
  const prefix =
    previewBytes === undefined
      ? { text: rendered, bytes: utf8.encode(rendered).byteLength }
      : utf8Prefix(rendered, previewBytes)
  const preview =
    prefix.text.length < rendered.length
      ? prefix.text
        ? `${prefix.text}…`
        : "[content omitted from older history]"
      : rendered
  const identity = blocks.some((block) => block?.type !== "text") ? canonicalToolJson(blocks) : text
  return {
    text: `${label} (${name}): ${preview}\n[result digest ${digest(identity, 16)}]`,
    previewedBytes: prefix.bytes,
  }
}

function transcriptEntry(message: PiMessage): string | undefined {
  if (message.role === "user") {
    const text = historicalUserEntry(message.content, "user")
    return text ? `User: ${text}` : undefined
  }
  if (message.role === "developer") {
    const text = historicalUserEntry(message.content, "developer")
    return text ? `omp developer instruction: ${text}` : undefined
  }
  if (message.role === "assistant") {
    const entry = assistantEntry(message)
    return entry ? `Assistant: ${entry}` : undefined
  }
  return undefined
}

function transcriptEntries(messages: PiMessage[]): string[] {
  const entries = new Array<string | undefined>(messages.length)
  let remainingToolResultBytes = TOOL_RESULT_TOTAL_PREVIEW_BYTES
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!message) continue
    if (message.role === "toolResult") {
      const rendered = toolResultEntry(
        message,
        Math.min(TOOL_RESULT_PREVIEW_BYTES, remainingToolResultBytes),
      )
      entries[index] = rendered.text
      remainingToolResultBytes -= rendered.previewedBytes
    } else {
      entries[index] = transcriptEntry(message)
    }
  }
  return entries.filter((entry): entry is string => entry !== undefined)
}

function taggedSections(prompt: string, tags: readonly string[]): string[] | undefined {
  const sections: string[] = []
  for (const tag of tags) {
    const opening = `<${tag}>`
    const closing = `</${tag}>`
    const start = prompt.indexOf(opening)
    const firstClosing = prompt.indexOf(closing)
    if (start < 0) {
      // An unmatched marker may be user-authored text inside another section.
      // The stock shape is no longer unambiguous, so preserve the whole prompt.
      if (firstClosing >= 0) return undefined
      continue
    }
    const end = prompt.indexOf(closing, start + opening.length)
    if (
      end < 0 ||
      firstClosing < start ||
      prompt.indexOf(opening, start + opening.length) >= 0 ||
      prompt.indexOf(closing, end + closing.length) >= 0
    ) {
      return undefined
    }
    sections.push(prompt.slice(start, end + closing.length).trim())
  }
  return sections
}

interface OmpHarnessBounds {
  start: number
  end: number
}

function ompHarnessBounds(prompt: string): OmpHarnessBounds | undefined {
  let cursor = 0
  let start = -1
  for (const [index, anchor] of OMP_HARNESS_ANCHORS.entries()) {
    const found = prompt.indexOf(anchor, cursor)
    if (found < 0) return undefined
    if (index === 0) start = found
    cursor = found + anchor.length
  }
  // The generated prompt's terminal critical block follows </yielding>.
  // Anchoring there avoids confusing it with the optional auto-QA block.
  const criticalStart = prompt.indexOf("<critical>", cursor)
  if (criticalStart < 0) return undefined
  const closing = "</critical>"
  const criticalEnd = prompt.indexOf(closing, criticalStart + "<critical>".length)
  if (criticalEnd < 0 || start < 0) return undefined
  return { start, end: criticalEnd + closing.length }
}

function isOmpProjectPrompt(prompt: string): boolean {
  return prompt.startsWith(OMP_PROJECT_PROMPT_HEADER) && prompt.includes("<workstation>")
}

function projectAppendPrompt(prompt: string): string | undefined {
  const closing = "</critical>"
  const end = prompt.indexOf(closing)
  if (end < 0) return undefined
  const append = prompt.slice(end + closing.length).trim()
  if (!append) return undefined
  const neutralized = append
    .replace(
      "## Auto-Learn (experimental)",
      "## OMP Auto-Learn Guidance (host-side; use only explicitly offered tools)",
    )
    .replace(
      "## MCP Server Instructions\n\nThe following instructions are provided by connected MCP servers. They are server-controlled and may not be verified.",
      "## OMP MCP Server Instructions (host-side)\n\nThese instructions describe omp's connected MCP environment; use only facilities represented by an explicitly offered OMP tool.",
    )
    .replace(
      /^# Memory Guidance$/m,
      "# OMP Memory Context (host-side; use only explicitly offered tools)",
    )
    .replace(/^# Memory$/m, "# OMP Memory Context (host-side; use only explicitly offered tools)")
  return `${OMP_APPEND_ADAPTER_NOTE}\n\n${neutralized}`
}

function xdevInstruction(stock: string): string | undefined {
  const start = stock.indexOf(OMP_XDEV_HEADER)
  if (start < 0 || stock.indexOf(OMP_XDEV_HEADER, start + OMP_XDEV_HEADER.length) >= 0) {
    return undefined
  }
  const end = stock.indexOf(OMP_TOOL_POLICY_HEADER, start + OMP_XDEV_HEADER.length)
  if (end < 0 || stock.indexOf(OMP_TOOL_POLICY_HEADER, end + OMP_TOOL_POLICY_HEADER.length) >= 0) {
    return undefined
  }
  const section = stock.slice(start, end).trim()
  if (
    !section.includes("Additional tools are mounted as virtual devices") ||
    !section.includes("JSON args object") ||
    !section.includes("xd://")
  ) {
    return undefined
  }
  return `${OMP_XDEV_ADAPTER_NOTE}\n\n${section}`
}

function appendOmpProjectInstructions(prompt: string, instructions: string[]): boolean {
  const sections = taggedSections(prompt, OMP_DURABLE_PROJECT_SECTIONS)
  if (!sections) return false
  instructions.push(...sections)
  const append = projectAppendPrompt(prompt)
  if (append) instructions.push(append)
  return true
}

function appendOmpHarnessInstructions(
  prompt: string,
  bounds: OmpHarnessBounds,
  instructions: string[],
): boolean {
  const stock = prompt.slice(bounds.start, bounds.end)
  const sections = taggedSections(stock, OMP_DURABLE_RULE_SECTIONS)
  if (!sections) return false
  const additions = [...sections]
  const xdev = xdevInstruction(stock)
  if (xdev) additions.push(xdev)

  const prefix = prompt.slice(0, bounds.start).trim()
  if (prefix) additions.push(`${OMP_APPEND_ADAPTER_NOTE}\n\n${prefix}`)

  const suffix = prompt.slice(bounds.end).trim()
  if (!suffix) {
    instructions.push(...additions)
    return true
  }

  // Autoresearch joins the entire ordinary systemPrompt array and appends its
  // mode contract in one replacement block. Parse the joined PROJECT portion
  // and preserve the wrapper suffix instead of misclassifying the whole block
  // as stock harness boilerplate.
  const projectStart = suffix.startsWith(OMP_PROJECT_PROMPT_HEADER) ? 0 : -1
  const autoresearchStart =
    projectStart === 0 &&
    suffix.includes("Autoresearch mode is active.") &&
    suffix.includes(OMP_AUTORESEARCH_HEADER)
      ? suffix.indexOf(OMP_AUTORESEARCH_HEADER)
      : -1
  if (autoresearchStart >= 0) {
    if (!appendOmpProjectInstructions(suffix.slice(0, autoresearchStart), additions)) return false
    additions.push(`${OMP_APPEND_ADAPTER_NOTE}\n\n${suffix.slice(autoresearchStart).trim()}`)
    instructions.push(...additions)
    return true
  }

  // A copied stock prompt in SYSTEM.md may carry custom text around the stock
  // body. Preserve that text; an ambiguous shape must never silently discard
  // user-authored instructions.
  additions.push(`${OMP_APPEND_ADAPTER_NOTE}\n\n${suffix}`)
  instructions.push(...additions)
  return true
}

/**
 * Keep instructions that still make sense inside the capture-only Claude Code
 * worker without copying omp's rendered tool contract. The stock coding-agent
 * prompt has ordered structural boundaries and keeps configured rules in
 * tagged sections; its separate PROJECT block carries AGENTS/context files and
 * append text. Text outside the stock boundaries, plus prompts whose boundary
 * is ambiguous, is preserved rather than risking lost custom instructions.
 */
function systemInstructionEntries(context: PiContext): string[] {
  if (!Array.isArray(context.systemPrompt)) return []
  const instructions: string[] = []
  for (const value of context.systemPrompt) {
    if (typeof value !== "string") continue
    const prompt = value.trim()
    if (!prompt) continue

    const harnessBounds = ompHarnessBounds(prompt)
    if (harnessBounds) {
      if (!appendOmpHarnessInstructions(prompt, harnessBounds, instructions)) {
        instructions.push(prompt)
      }
      continue
    }

    if (isOmpProjectPrompt(prompt)) {
      if (!appendOmpProjectInstructions(prompt, instructions)) instructions.push(prompt)
      continue
    }

    instructions.push(prompt)
  }
  return instructions.map((instruction) => `omp system instruction: ${instruction}`)
}

/**
 * Canonicalize an omp provider Context into the picker core's neutral turn
 * shape. omp resends full history every request; the canonical transcript and
 * its prefix hash let the core detect divergence exactly like the OpenCode
 * adapter. Durable system instructions are part of that canonical prefix so a
 * changed AGENTS/rules/custom/advisor context replaces the worker. Stock omp
 * tool boilerplate is excluded because OpenClaude supplies an exact per-turn
 * host-tool catalog. The stock xd:// device section is retained when present
 * because it describes how discoverable OMP tools are reached through write.
 */
export function extractOmpTurn(context: PiContext): OmpTurn {
  const messages = Array.isArray(context.messages)
    ? context.messages.filter((message): message is PiMessage =>
        Boolean(message && typeof message === "object" && "role" in message),
      )
    : []
  if (!messages.length) {
    throw new PickerError("messages must be a non-empty array", 400, "invalid_messages")
  }

  // Ordinary prompts end in a contiguous user/developer batch. After OMP
  // executes a provider-emitted call, it invokes the provider again with one
  // or more trailing toolResult messages instead. Exclude either incremental
  // batch from the prefix hash so it matches the cursor committed for the
  // preceding assistant response.
  const latestRole = messages.at(-1)?.role ?? ""
  const toolContinuation = latestRole === "toolResult"
  const isPromptSegment = (role: string) => role === "user" || role === "developer"
  if (!toolContinuation && !isPromptSegment(latestRole)) {
    throw new PickerError(
      "the newest omp message must be a user, developer, or tool-result turn",
      400,
      "missing_user_turn",
    )
  }

  let prefixEnd = messages.length
  while (
    prefixEnd > 0 &&
    (toolContinuation
      ? messages[prefixEnd - 1]?.role === "toolResult"
      : isPromptSegment(messages[prefixEnd - 1]?.role ?? ""))
  ) {
    prefixEnd--
  }
  const trailingMessages = messages.slice(prefixEnd)

  const trailing: string[] = []
  for (const message of trailingMessages) {
    if (message.role === "toolResult") {
      // Claude needs the complete result for the immediate continuation. Only
      // historical transcript entries are previewed; their digest still binds
      // cursor identity to the full content without endlessly replaying it.
      trailing.push(toolResultEntry(message).text)
      continue
    }
    if (message.role !== "user" && message.role !== "developer") continue
    const content = userText(message.content)
    if (content.unsupported.length) {
      throw new PickerError(
        `picker mode currently supports text turns only (found ${content.unsupported.join(", ")})`,
        400,
        "unsupported_content",
      )
    }
    const text = content.text.trim()
    if (!text) continue
    // Developer segments are folded into the incremental prompt so post-commit
    // injected context is delivered with the turn instead of forcing a fresh
    // worker; a bare "User:"/"omp developer instruction:" label keeps Claude's
    // view of who authored each segment.
    trailing.push(message.role === "developer" ? `omp developer instruction: ${text}` : text)
  }
  const latest = trailing.join("\n\n").trim()
  if (!latest) throw new PickerError("the newest omp turn is empty", 400, "empty_prompt")
  if (latest.length > 500_000) {
    throw new PickerError("the newest user turn exceeds 500 KB", 413, "prompt_too_large")
  }

  const systemEntries = systemInstructionEntries(context)
  const messageEntries = transcriptEntries(messages)
  const entries = [...systemEntries, ...messageEntries]
  const transcript = entries.join("\n\n")

  const priorMessageEntries = transcriptEntries(messages.slice(0, prefixEnd))
  const prefixEntries = [...systemEntries, ...priorMessageEntries]
  const prefix = prefixEntries.join("\n\n")

  const bootstrap = !priorMessageEntries.length
    ? systemEntries.length
      ? transcript
      : latest
    : [
        "You are taking over an existing omp conversation. Use this transcript as context, then answer the final user turn. Do not repeat the transcript.",
        "",
        transcript.length <= 450_000
          ? transcript
          : [
              ...systemEntries,
              "Earlier conversation transcript omitted because it was too large.",
              `Current omp turn: ${latest}`,
            ].join("\n\n"),
      ].join("\n")

  return {
    latest,
    bootstrap,
    transcript,
    prefixHash: digest(prefix, 64),
    messageKey: digest(transcript, 48),
  }
}
