import { appendFile, stat, truncate } from "node:fs/promises"
import type { HookEvent } from "../types.js"
import { ensurePrivateDir, workerPaths } from "./paths.js"

const MAX_EVENT_LOG_BYTES = 2 * 1024 * 1024

function redact(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[truncated]"
  if (typeof value === "string") return value.length > 1_000 ? `${value.slice(0, 1_000)}…` : value
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => redact(item, depth + 1))
  if (!value || typeof value !== "object") return value

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .slice(0, 50)
      .map(([key, entry]) => [
        key,
        /token|secret|password|authorization|cookie|api[_-]?key/i.test(key)
          ? "[redacted]"
          : redact(entry, depth + 1),
      ]),
  )
}

export function eventFromHook(
  input: Record<string, unknown>,
  options: { includeToolInput?: boolean } = {},
): HookEvent {
  const now = new Date().toISOString()
  const eventName = String(input.hook_event_name ?? "Unknown")
  const event: HookEvent = {
    sequence: `${Date.now()}-${crypto.randomUUID()}`,
    captured_at: now,
    hook_event_name: eventName,
  }

  if (typeof input.session_id === "string") event.session_id = input.session_id
  if (typeof input.prompt_id === "string") event.prompt_id = input.prompt_id
  if (typeof input.cwd === "string") event.cwd = input.cwd
  if (typeof input.tool_name === "string") event.tool_name = input.tool_name
  if (typeof input.tool_use_id === "string") event.tool_use_id = input.tool_use_id
  if (options.includeToolInput && "tool_input" in input) {
    event.tool_input_preview = redact(input.tool_input)
  }
  if (typeof input.duration_ms === "number") event.duration_ms = input.duration_ms
  if (typeof input.error === "string") event.error = input.error.slice(0, 500)
  if (typeof input.error_details === "string") {
    event.error_details = input.error_details.slice(0, 1_500)
  }
  if (typeof input.delta === "string") event.message_delta = input.delta.slice(0, 4_000)
  if (eventName === "Stop" && typeof input.last_assistant_message === "string") {
    event.message_delta = input.last_assistant_message.slice(0, 8_000)
    event.final = true
  }
  if (typeof input.final === "boolean") event.final = input.final
  return event
}

export async function appendHookEvent(
  workerId: string,
  event: HookEvent,
  home?: string,
): Promise<void> {
  const paths = workerPaths(workerId, home)
  await ensurePrivateDir(paths.dir)
  try {
    if ((await stat(paths.events)).size > MAX_EVENT_LOG_BYTES) await truncate(paths.events, 0)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  await appendFile(paths.events, `${JSON.stringify(event)}\n`, { mode: 0o600 })
}
