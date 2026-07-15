#!/usr/bin/env bun
import { appendHookEvent, eventFromHook } from "./runtime/events.js"
import { withWorkerLock } from "./runtime/lock.js"
import { readWorkerState } from "./runtime/state.js"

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
  const workerId = process.env.OPENCLAUDE_WORKER_ID
  const generation = process.env.OPENCLAUDE_GENERATION
  if (!workerId || !generation) return

  try {
    const raw = await new Response(Bun.stdin.stream()).text()
    const input = JSON.parse(raw) as Record<string, unknown>
    const finishing = await withWorkerLock(workerId, async () => {
      const state = await readWorkerState(workerId)
      if (!state || state.generation !== generation) return false
      await appendHookEvent(
        workerId,
        eventFromHook(input, {
          includeToolInput: process.env.OPENCLAUDE_LOG_TOOL_INPUTS === "1",
        }),
      )
      return state.phase === "finishing" && Boolean(state.active_request_id)
    })

    const isPreTool = input.hook_event_name === "PreToolUse"
    const isReply = input.tool_name === "mcp__openclaude__reply"
    if (isPreTool && finishing && !isReply) {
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
  }
}

await main()
