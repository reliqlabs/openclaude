import { digest, PickerError } from "../picker/core.js"
import type { PiContext, PiMessage, PiTextContent, PiUserContent } from "./pi-types.js"

const TOOL_RESULT_PREVIEW_LIMIT = 400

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

function assistantEntry(message: Extract<PiMessage, { role: "assistant" }>): string | undefined {
  if (!Array.isArray(message.content)) return undefined
  const lines: string[] = []
  const text: string[] = []
  for (const block of message.content) {
    if (!block || typeof block !== "object") continue
    if (block.type === "text" && typeof (block as PiTextContent).text === "string") {
      text.push((block as PiTextContent).text)
    } else if (
      block.type === "toolCall" &&
      typeof (block as { name?: unknown }).name === "string"
    ) {
      // Deterministic placeholder: names are stable across retries, argument
      // payloads are large and irrelevant to divergence detection.
      lines.push(`[ran tool ${(block as { name: string }).name}]`)
    }
    // thinking / redactedThinking / images are omitted from the canonical form.
  }
  const joined = [text.join("\n").trim(), ...lines].filter(Boolean).join("\n")
  return joined ? joined : undefined
}

function toolResultEntry(message: Extract<PiMessage, { role: "toolResult" }>): string {
  const text = (Array.isArray(message.content) ? message.content : [])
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
  if (!text) return `${label} (${name})`
  const preview =
    text.length > TOOL_RESULT_PREVIEW_LIMIT ? `${text.slice(0, TOOL_RESULT_PREVIEW_LIMIT)}…` : text
  return `${label} (${name}): ${preview}`
}

function transcriptEntry(message: PiMessage): string | undefined {
  if (message.role === "user") {
    const text = userText(message.content).text.trim()
    return text ? `User: ${text}` : undefined
  }
  if (message.role === "developer") {
    const text = userText(message.content).text.trim()
    return text ? `omp developer instruction: ${text}` : undefined
  }
  if (message.role === "assistant") {
    const entry = assistantEntry(message)
    return entry ? `Assistant: ${entry}` : undefined
  }
  if (message.role === "toolResult") return toolResultEntry(message)
  return undefined
}

/**
 * Canonicalize an omp provider Context into the picker core's neutral turn
 * shape. omp resends full history every request; the canonical transcript and
 * its prefix hash let the core detect divergence exactly like the OpenCode
 * adapter. omp's own system prompt is deliberately excluded: it describes
 * omp's tool surface, changes across omp releases, and Claude Code builds its
 * own system context.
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

  // omp appends developer-role messages after the user prompt (auto-read
  // @file mentions, next-turn injections, xdev mount notices) and can drive
  // agent-initiated continuation turns with no trailing user message at all.
  // The incremental turn is therefore the trailing contiguous run of user and
  // developer messages, which must contain at least one user turn.
  const isTrailing = (role: string) => role === "user" || role === "developer"
  if (!isTrailing(messages.at(-1)?.role ?? "")) {
    throw new PickerError(
      "the newest omp message must be a user or developer turn",
      400,
      "missing_user_turn",
    )
  }

  let prefixEnd = messages.length
  while (prefixEnd > 0 && isTrailing(messages[prefixEnd - 1]?.role ?? "")) prefixEnd--
  const trailingMessages = messages.slice(prefixEnd)

  const trailing: string[] = []
  for (const message of trailingMessages) {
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
  if (!latest) throw new PickerError("the newest user turn is empty", 400, "empty_prompt")
  if (latest.length > 500_000) {
    throw new PickerError("the newest user turn exceeds 500 KB", 413, "prompt_too_large")
  }

  const entries = messages
    .map(transcriptEntry)
    .filter((entry): entry is string => entry !== undefined)
  const transcript = entries.join("\n\n")

  const prefixEntries = messages
    .slice(0, prefixEnd)
    .map(transcriptEntry)
    .filter((entry): entry is string => entry !== undefined)
  const prefix = prefixEntries.join("\n\n")

  const bootstrap = !prefixEntries.length
    ? latest
    : [
        "You are taking over an existing omp conversation. Use this transcript as context, then answer the final user turn. Do not repeat the transcript.",
        "",
        transcript.length <= 450_000
          ? transcript
          : `Earlier transcript omitted because it was too large.\n\nUser: ${latest}`,
      ].join("\n")

  return {
    latest,
    bootstrap,
    transcript,
    prefixHash: digest(prefix, 64),
    messageKey: digest(transcript, 48),
  }
}
