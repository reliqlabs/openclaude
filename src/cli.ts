#!/usr/bin/env bun
import { attachCommand, doctor, startWorker, stopWorker } from "./manager.js"
import {
  decidePermission,
  getRequest,
  listWorkerSnapshots,
  sendMessage,
  waitForRequest,
  workerSnapshot,
} from "./client.js"
import type { RequestRecord, StartWorkerOptions, WorkerSnapshot } from "./types.js"

const HELP = `openclaude — persistent Claude Code Channel workers for OpenCode

Usage:
  openclaude start <worker> [options]
  openclaude send <worker> <message...> [--timeout 120]
  openclaude wait <worker> <request-id> [--timeout 120]
  openclaude status [worker] [--json]
  openclaude list [--json]
  openclaude attach <worker>
  openclaude allow <worker> <permission-id>
  openclaude deny <worker> <permission-id>
  openclaude stop <worker>
  openclaude doctor [--json]

Start options:
  --cwd <path>                 Project directory (default: current directory)
  --worktree <mode>           current, external, or claude (default: current)
  --worktree-name <name>      Name for a Claude-native worktree
  --worktree-path <path>      Path for an OpenClaude-managed external worktree
  --base-ref <ref>            Base ref for an external worktree (default: HEAD)
  --model <model>             Claude model or alias
  --permission-mode <mode>    manual, acceptEdits, auto, plan, or bypass
  --bypass-permissions        Alias for --permission-mode bypass
  --accept-development-channel-risk
                               Confirm Claude's custom-channel warning in tmux
  --fresh                     Start a new Claude session instead of resuming
  --replace                   Replace an existing tmux worker with this name

Send options:
  --no-wait                   Return the request id immediately
  --timeout <seconds>         Wait timeout (default: 120)
  --json                      Machine-readable output

Use '-' as the message to read it from stdin.`

interface ParsedArgs {
  positionals: string[]
  flags: Map<string, string | boolean>
}

function parseArgs(args: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags = new Map<string, string | boolean>()
  const booleanFlags = new Set([
    "json",
    "no-wait",
    "fresh",
    "replace",
    "bypass-permissions",
    "accept-development-channel-risk",
    "help",
  ])

  let positionalOnly = false
  for (let index = 0; index < args.length; index++) {
    const value = args[index]
    if (!value) continue
    if (value === "--") {
      positionalOnly = true
      continue
    }
    if (positionalOnly || !value.startsWith("--")) {
      positionals.push(value)
      continue
    }
    const [rawName, inline] = value.slice(2).split("=", 2)
    if (!rawName) continue
    if (inline !== undefined) {
      flags.set(rawName, inline)
    } else if (booleanFlags.has(rawName)) {
      flags.set(rawName, true)
    } else {
      const next = args[index + 1]
      if (!next || next.startsWith("--")) throw new Error(`Missing value for --${rawName}`)
      flags.set(rawName, next)
      index++
    }
  }
  return { positionals, flags }
}

function flag(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags.get(name)
  return typeof value === "string" ? value : undefined
}

function required(value: string | undefined, label: string): string {
  if (!value) throw new Error(`Missing ${label}`)
  return value
}

function timeoutSeconds(parsed: ParsedArgs): number {
  const timeout = Number(flag(parsed, "timeout") ?? "120")
  if (!Number.isFinite(timeout) || timeout < 0) {
    throw new Error("--timeout must be a non-negative number")
  }
  return timeout
}

async function stdinText(): Promise<string> {
  return (await new Response(Bun.stdin.stream()).text()).trim()
}

function formatTime(epochSeconds: number | undefined): string {
  if (!epochSeconds) return "unknown"
  return new Date(epochSeconds * 1_000).toLocaleString()
}

function formatWorker(worker: WorkerSnapshot): string {
  const status = worker.status
  const model = status?.model?.display_name ?? status?.model?.id
  const five = status?.rate_limits?.five_hour
  const week = status?.rate_limits?.seven_day
  const phase = worker.online ? worker.phase : "offline"
  const lines = [
    `${worker.id}: ${phase}${model ? ` · ${model}` : ""}`,
    `  cwd: ${status?.cwd ?? status?.worktree?.path ?? worker.cwd}`,
    `  tmux: ${worker.tmux_session}`,
    `  session: ${worker.session_id}`,
  ]
  if (five || week) {
    lines.push(
      `  limits: ${five ? `5h ${Math.round(five.used_percentage)}% used (resets ${formatTime(five.resets_at)})` : "5h unavailable"}`,
      `          ${week ? `7d ${Math.round(week.used_percentage)}% used (resets ${formatTime(week.resets_at)})` : "7d unavailable"}`,
    )
  } else {
    lines.push("  limits: unavailable until this subscriber session completes its first API response")
  }
  if (worker.active_request_id) lines.push(`  request: ${worker.active_request_id}`)
  for (const permission of worker.pending_permissions) {
    lines.push(
      `  permission ${permission.request_id}: ${permission.tool_name} — ${permission.description}`,
    )
  }
  if (worker.error) lines.push(`  error: ${worker.error}`)
  return lines.join("\n")
}

function formatRequest(record: RequestRecord): string {
  const replies = record.replies.map((reply) => `[${reply.kind}] ${reply.text}`).join("\n")
  return replies || `Request ${record.id}: ${record.phase}`
}

async function commandStart(parsed: ParsedArgs): Promise<WorkerSnapshot> {
  const id = required(parsed.positionals[0], "worker name")
  const mode = (flag(parsed, "worktree") ?? "current") as StartWorkerOptions["worktreeMode"]
  if (!mode || !["current", "external", "claude"].includes(mode)) {
    throw new Error("--worktree must be current, external, or claude")
  }
  const requestedPermission = parsed.flags.has("bypass-permissions")
    ? "bypass"
    : flag(parsed, "permission-mode")
  if (
    requestedPermission &&
    !["manual", "acceptEdits", "auto", "plan", "bypass"].includes(requestedPermission)
  ) {
    throw new Error("--permission-mode must be manual, acceptEdits, auto, plan, or bypass")
  }

  const worktreeName = flag(parsed, "worktree-name")
  const worktreePath = flag(parsed, "worktree-path")
  const baseRef = flag(parsed, "base-ref")
  const model = flag(parsed, "model")
  const options: StartWorkerOptions = {
    id,
    cwd: flag(parsed, "cwd") ?? process.cwd(),
    worktreeMode: mode,
    resume: !parsed.flags.has("fresh"),
    replace: parsed.flags.has("replace"),
    acceptDevelopmentChannelRisk: parsed.flags.has("accept-development-channel-risk"),
    ...(worktreeName ? { worktreeName } : {}),
    ...(worktreePath ? { externalWorktreePath: worktreePath } : {}),
    ...(baseRef ? { externalBaseRef: baseRef } : {}),
    ...(model ? { model } : {}),
    ...(requestedPermission
      ? {
          permissionMode: requestedPermission as NonNullable<
            StartWorkerOptions["permissionMode"]
          >,
        }
      : {}),
  }
  return startWorker(options)
}

async function commandSend(parsed: ParsedArgs): Promise<RequestRecord> {
  const id = required(parsed.positionals[0], "worker name")
  const rawMessage = parsed.positionals.slice(1).join(" ")
  const text = rawMessage === "-" || !rawMessage ? await stdinText() : rawMessage
  if (!text) throw new Error("Message is empty")
  const record = await sendMessage(id, text)
  if (parsed.flags.has("no-wait")) return record
  return waitForRequest(id, record.id, { timeoutMs: timeoutSeconds(parsed) * 1_000 })
}

async function main(): Promise<void> {
  const command = process.argv[2]
  const parsed = parseArgs(process.argv.slice(3))
  if (!command || command === "help" || command === "--help" || parsed.flags.has("help")) {
    process.stdout.write(`${HELP}\n`)
    return
  }
  const jsonOutput = parsed.flags.has("json")
  let output: unknown

  switch (command) {
    case "start": {
      const worker = await commandStart(parsed)
      output = worker
      if (!jsonOutput) {
        process.stdout.write(`${formatWorker(worker)}\n`)
        if (!worker.online) {
          process.stdout.write(
            `\nClaude may be waiting for first-run trust or Channel consent.\nAttach: ${attachCommand(worker)}\n`,
          )
        }
        return
      }
      break
    }
    case "send": {
      const record = await commandSend(parsed)
      output = record
      if (!jsonOutput) {
        process.stdout.write(`${formatRequest(record)}\n`)
        if (!["completed", "needs_input", "failed"].includes(record.phase)) {
          process.stdout.write(`Request still ${record.phase}; wait with: openclaude wait ${parsed.positionals[0]} ${record.id}\n`)
        }
        return
      }
      break
    }
    case "wait": {
      const id = required(parsed.positionals[0], "worker name")
      const requestId = required(parsed.positionals[1], "request id")
      output = await waitForRequest(id, requestId, {
        timeoutMs: timeoutSeconds(parsed) * 1_000,
      })
      if (!jsonOutput) {
        process.stdout.write(`${formatRequest(output as RequestRecord)}\n`)
        return
      }
      break
    }
    case "status": {
      const id = parsed.positionals[0]
      output = id ? await workerSnapshot(id) : await listWorkerSnapshots()
      if (!jsonOutput) {
        const workers = Array.isArray(output) ? output : output ? [output] : []
        process.stdout.write(
          workers.length ? `${workers.map(formatWorker).join("\n\n")}\n` : "No OpenClaude workers found.\n",
        )
        return
      }
      break
    }
    case "list": {
      output = await listWorkerSnapshots()
      if (!jsonOutput) {
        const workers = output as WorkerSnapshot[]
        process.stdout.write(
          workers.length ? `${workers.map(formatWorker).join("\n\n")}\n` : "No OpenClaude workers found.\n",
        )
        return
      }
      break
    }
    case "allow":
    case "deny": {
      const id = required(parsed.positionals[0], "worker name")
      const requestId = required(parsed.positionals[1], "permission id")
      output = await decidePermission(id, requestId, command === "allow" ? "allow" : "deny")
      break
    }
    case "stop": {
      output = await stopWorker(required(parsed.positionals[0], "worker name"))
      break
    }
    case "attach": {
      const worker = await workerSnapshot(required(parsed.positionals[0], "worker name"))
      if (!worker) throw new Error("Worker not found")
      const child = Bun.spawn(["tmux", "attach", "-t", `=${worker.tmux_session}`], {
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      })
      process.exit(await child.exited)
    }
    case "doctor": {
      output = await doctor()
      break
    }
    case "request": {
      output = await getRequest(
        required(parsed.positionals[0], "worker name"),
        required(parsed.positionals[1], "request id"),
      )
      break
    }
    default:
      throw new Error(`Unknown command: ${command}\n\n${HELP}`)
  }

  process.stdout.write(
    `${jsonOutput || typeof output !== "string" ? JSON.stringify(output, null, 2) : output}\n`,
  )
}

main().catch((error) => {
  process.stderr.write(`openclaude: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
