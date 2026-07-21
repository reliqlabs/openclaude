import { createHash } from "node:crypto"
import type { HostToolCall, HostToolChoice } from "../types.js"

/** Stable JSON used to bind OMP tool calls and results to transcript identity. */
export function canonicalToolJson(value: unknown): string {
  const seen = new WeakSet<object>()
  const normalize = (entry: unknown): unknown => {
    if (
      entry === null ||
      typeof entry === "string" ||
      typeof entry === "number" ||
      typeof entry === "boolean"
    ) {
      return entry
    }
    if (typeof entry === "bigint") return entry.toString()
    if (Array.isArray(entry)) return entry.map(normalize)
    if (entry && typeof entry === "object") {
      if (seen.has(entry)) return "[circular]"
      seen.add(entry)
      const normalized = Object.fromEntries(
        Object.keys(entry as Record<string, unknown>)
          .sort()
          .map((key) => [key, normalize((entry as Record<string, unknown>)[key])]),
      )
      seen.delete(entry)
      return normalized
    }
    return String(entry)
  }
  return JSON.stringify(normalize(value))
}

function shortDigest(value: string, length: number): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length)
}

/** Must match the assistant history entry generated from OMP's canonical call. */
export function canonicalToolCallEntry(call: HostToolCall): string {
  return `[ran tool ${call.name} args=${shortDigest(canonicalToolJson(call.arguments), 16)}]`
}

export function selectedHostTool(choice: HostToolChoice | undefined): string | undefined {
  if (!choice || typeof choice === "string") return undefined
  if (choice.type === "tool") return choice.name
  return "function" in choice ? choice.function.name : choice.name
}

export function hostChoiceRequiresTool(choice: HostToolChoice | undefined): boolean {
  return (
    choice === "any" || choice === "required" || (Boolean(choice) && typeof choice === "object")
  )
}
