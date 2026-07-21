#!/usr/bin/env bun
import { appendHookEvent, eventFromHook } from "./runtime/events.js"
import { withWorkerLock } from "./runtime/lock.js"
import { processExists, readRequest, readWorkerState, writeWorkerState } from "./runtime/state.js"

function deny(reason: string): void {
  process.stdout.write(
    `${JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    })}\n`,
  )
}

async function main(): Promise<void> {
  let isPreTool = false
  try {
    const raw = await new Response(Bun.stdin.stream()).text()
    const input = JSON.parse(raw) as Record<string, unknown>
    isPreTool = input.hook_event_name === "PreToolUse"
    const workerId = process.env.OPENCLAUDE_WORKER_ID
    const generation = process.env.OPENCLAUDE_GENERATION
    if (!workerId || !generation) {
      if (isPreTool) {
        deny(
          "OpenClaude hook identity is missing; native tool execution is denied because this worker generation cannot be verified.",
        )
      }
      return
    }
    const status = await withWorkerLock(
      workerId,
      async () => {
        const state = await readWorkerState(workerId)
        if (!state || state.generation !== generation) return "stale" as const
        await appendHookEvent(
          workerId,
          eventFromHook(input, {
            includeToolInput: process.env.OPENCLAUDE_LOG_TOOL_INPUTS === "1",
          }),
        )
        if (state.phase === "finishing" && state.active_request_id) return "finishing" as const
        if (
          !state.active_request_id ||
          (state.phase !== "busy" && state.phase !== "waiting_permission")
        ) {
          return "inactive" as const
        }

        const heartbeatFresh = state.last_seen_at
          ? Date.now() - Date.parse(state.last_seen_at) < 10_000
          : false
        if (!state.port || !processExists(state.channel_pid) || !heartbeatFresh) {
          state.phase = "finishing"
          state.pending_permissions = []
          state.error = "OpenClaude Channel lease is not live; native tools are fenced"
          await writeWorkerState(state)
          return "unavailable" as const
        }

        try {
          const record = await readRequest(workerId, state.active_request_id)
          if (
            !record ||
            record.phase === "finishing" ||
            ["tool_call", "completed", "needs_input", "failed"].includes(record.phase) ||
            record.replies.some((reply) => reply.kind !== "progress")
          ) {
            state.phase = "finishing"
            state.pending_permissions = []
            state.error = record?.error ?? "OpenClaude active request is already terminal"
            await writeWorkerState(state)
            return "finishing" as const
          }
        } catch (error) {
          state.phase = "finishing"
          state.pending_permissions = []
          state.error = `OpenClaude active request cannot be verified: ${error instanceof Error ? error.message : String(error)}`
          await writeWorkerState(state)
          return "unavailable" as const
        }
        return "active" as const
      },
      // Claude's configured command-hook timeout is 10 seconds. Fail inside
      // that budget so PreToolUse can print an explicit deny before Claude
      // terminates the hook process.
      { timeoutMs: 8_000 },
    )

    const isChannelCaptureTool =
      input.tool_name === "mcp__openclaude__reply" ||
      input.tool_name === "mcp__openclaude__omp_tool"
    if (isPreTool && status === "stale") {
      deny(
        "This OpenClaude worker generation is no longer current. Native tool execution is fenced until the current worker accepts a new turn.",
      )
    } else if (isPreTool && (status === "inactive" || status === "unavailable")) {
      deny(
        "OpenClaude has no active request for this worker generation. Native tool execution is denied until a new turn is durably admitted.",
      )
    } else if (isPreTool && status === "finishing" && !isChannelCaptureTool) {
      deny(
        "This OpenClaude turn already submitted a terminal reply and is waiting for Claude's Stop hook. Start further work in the next turn.",
      )
    } else if (isPreTool && input.tool_name === "AskUserQuestion") {
      deny(
        "This is a remote OpenClaude turn. Ask through mcp__openclaude__reply with kind=question instead.",
      )
    }
  } catch (error) {
    process.stderr.write(
      `openclaude hook: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    if (isPreTool) {
      deny("OpenClaude could not verify this worker generation; native tool execution is denied.")
    }
  }
}

await main()
