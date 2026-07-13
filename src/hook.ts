#!/usr/bin/env bun
import { appendHookEvent, eventFromHook } from "./runtime/events.js"

async function main(): Promise<void> {
  const workerId = process.env.OPENCLAUDE_WORKER_ID
  if (!workerId) return

  try {
    const raw = await new Response(Bun.stdin.stream()).text()
    const input = JSON.parse(raw) as Record<string, unknown>
    await appendHookEvent(
      workerId,
      eventFromHook(input, { includeToolInput: process.env.OPENCLAUDE_LOG_TOOL_INPUTS === "1" }),
    )
    if (input.hook_event_name === "PreToolUse" && input.tool_name === "AskUserQuestion") {
      process.stdout.write(
        `${JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              "This is a remote OpenClaude turn. Ask through mcp__openclaude__reply with kind=question instead.",
          },
        })}\n`,
      )
    }
  } catch (error) {
    process.stderr.write(`openclaude hook: ${error instanceof Error ? error.message : String(error)}\n`)
  }
}

await main()
