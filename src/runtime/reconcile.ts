import { hostChoiceRequiresTool, selectedHostTool } from "../omp/tool-protocol.js"
import type { ClaudeReply, RequestPhase, RequestRecord, WorkerState } from "../types.js"
import { readRecentEvents, readRequest, writeRequest } from "./state.js"

export const MISSING_ACTIVE_REQUEST_ERROR = "missing_active_request"

const terminalPhase: Record<Exclude<ClaudeReply["kind"], "progress">, RequestPhase> = {
  tool: "tool_call",
  final: "completed",
  question: "needs_input",
  error: "failed",
}

function isTerminalReply(
  reply: ClaudeReply,
): reply is ClaudeReply & { kind: Exclude<ClaudeReply["kind"], "progress"> } {
  return reply.kind !== "progress"
}

function eventBelongsToRequest(
  event: Awaited<ReturnType<typeof readRecentEvents>>[number],
  state: WorkerState,
  record: RequestRecord,
): boolean {
  return (
    Boolean(event.prompt_id) &&
    Date.parse(event.captured_at) >= Date.parse(record.created_at) &&
    (!event.session_id || event.session_id === state.session_id) &&
    event.prompt_id !== state.last_completed_prompt_id
  )
}

export function inferRequestPromptId(
  state: WorkerState,
  record: RequestRecord,
  events: Awaited<ReturnType<typeof readRecentEvents>>,
): string | undefined {
  if (record.prompt_id) return record.prompt_id
  const candidates = events.filter((event) => eventBelongsToRequest(event, state, record))
  const replyTool = candidates
    .toReversed()
    .find(
      (event) =>
        event.hook_event_name === "PreToolUse" &&
        (event.tool_name === "mcp__openclaude__reply" ||
          event.tool_name === "mcp__openclaude__omp_tool"),
    )
  return replyTool?.prompt_id ?? candidates[0]?.prompt_id
}

export function inferToolUsePromptId(
  state: WorkerState,
  record: RequestRecord,
  events: Awaited<ReturnType<typeof readRecentEvents>>,
  toolName: string,
): string | undefined {
  return events
    .toReversed()
    .find(
      (event) =>
        eventBelongsToRequest(event, state, record) &&
        event.hook_event_name === "PreToolUse" &&
        event.tool_name === toolName,
    )?.prompt_id
}

/**
 * Reconcile a durable, prompt-correlated Stop/StopFailure event with the
 * active request. The caller must hold the worker lifecycle lock and persist
 * the mutated WorkerState after this returns.
 */
export async function reconcileActiveRequestFromHooks(
  state: WorkerState,
  home?: string,
  options: { preserveWorkerPhase?: boolean } = {},
): Promise<boolean> {
  const requestId = state.active_request_id
  if (!requestId) return false
  const record = await readRequest(state.id, requestId, home)
  if (!record) {
    state.pending_permissions = []
    if (!options.preserveWorkerPhase) state.phase = "finishing"
    state.error = `${MISSING_ACTIVE_REQUEST_ERROR}: durable request ${requestId} is missing; restart or stop this worker before sending another turn`
    return true
  }

  const events = await readRecentEvents(state.id, home, 100)
  const promptId = inferRequestPromptId(state, record, events)
  let recordChanged = false
  if (promptId && record.prompt_id !== promptId) {
    record.prompt_id = promptId
    recordChanged = true
  }

  const terminal = events
    .toReversed()
    .find(
      (event) =>
        (event.hook_event_name === "StopFailure" || event.hook_event_name === "Stop") &&
        eventBelongsToRequest(event, state, record) &&
        event.prompt_id === promptId,
    )
  if (!terminal) {
    if (recordChanged) await writeRequest(state.id, record, home)
    return false
  }

  const now = new Date().toISOString()
  if (terminal.hook_event_name === "StopFailure") {
    const reason = terminal.error ?? "unknown"
    const detail = terminal.error_details ? ` (${terminal.error_details})` : ""
    const text =
      reason === "rate_limit"
        ? "Claude Code hit its session rate limit before it could answer. See Claude usage status for the reset time."
        : `Claude Code could not complete the request: ${reason}${detail}`
    const alreadyRecorded =
      record.phase === "failed" &&
      record.error === reason &&
      record.replies.some((reply) => reply.kind === "error" && reply.text === text)
    record.phase = "failed"
    record.error = reason
    if (!alreadyRecorded) record.replies.push({ kind: "error", text, created_at: now })
  } else {
    const terminalReply = record.replies
      .toReversed()
      .filter((reply) => reply.metadata?.openclaude_internal_source !== "channel_transport")
      .find(isTerminalReply)
    if (terminalReply) {
      record.phase = terminalPhase[terminalReply.kind]
      if (terminalReply.kind === "error") record.error = terminalReply.text.slice(0, 4_000)
      else delete record.error
    } else if (terminal.message_delta) {
      if (hostChoiceRequiresTool(record.host_tool_choice)) {
        const selected = selectedHostTool(record.host_tool_choice)
        const text = selected
          ? `Claude Code stopped without requesting the required OMP tool ${selected}.`
          : "Claude Code stopped without requesting a required OMP tool."
        record.phase = "failed"
        record.error = "missing_required_host_tool"
        record.replies.push({ kind: "error", text, created_at: now })
      } else {
        record.phase = "completed"
        record.replies.push({
          kind: "final",
          text: terminal.message_delta,
          created_at: now,
          metadata: { fallback: "stop_hook" },
        })
        delete record.error
      }
    } else if (!["tool_call", "completed", "needs_input", "failed"].includes(record.phase)) {
      record.phase = "failed"
      record.error = "missing_channel_reply"
      record.replies.push({
        kind: "error",
        text: "Claude Code stopped without sending a Channel reply. Attach to the worker to inspect the session, then send a new request.",
        created_at: now,
      })
    }
  }

  await writeRequest(state.id, record, home)
  delete state.active_request_id
  if (promptId) state.last_completed_prompt_id = promptId
  state.pending_permissions = []
  if (!options.preserveWorkerPhase) {
    state.phase = record.phase === "failed" ? "error" : "idle"
  }
  if (record.error) state.error = record.error
  else delete state.error
  return true
}
