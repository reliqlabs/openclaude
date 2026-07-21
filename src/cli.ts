#!/usr/bin/env bun
import {
  decidePermission,
  getRequest,
  listWorkerSnapshots,
  sendMessage,
  waitForRequest,
  workerSnapshot,
} from "./client.js"
import { attachCommand, doctor, startWorker, stopWorker } from "./manager.js"
import type { RequestRecord, StartWorkerOptions, WorkerSnapshot } from "./types.js"

const HELP = `openclaude — persistent Claude Code Channel workers for OpenCode

Usage:
  openclaude --version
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
  openclaude request <worker> <request-id> [--json]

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

Send and wait options:
  --timeout <seconds>         Wait timeout (default: 120)

General options:
  -h, --help                  Show this help
  -v, --version               Show the OpenClaude version
  --json                      Machine-readable output where supported

Blocking send/wait exits with 1 when Claude fails the request and 2 when the
timeout expires while it is still active. --no-wait exits successfully after
submission. Use '-' or omit the message to read it from stdin.`

interface ParsedArgs {
  positionals: string[]
  flags: Map<string, string | boolean>
}

const BOOLEAN_FLAGS = new Set([
  "json",
  "no-wait",
  "fresh",
  "replace",
  "bypass-permissions",
  "accept-development-channel-risk",
  "help",
  "version",
])

const VALUE_FLAGS = new Set([
  "cwd",
  "worktree",
  "worktree-name",
  "worktree-path",
  "base-ref",
  "model",
  "permission-mode",
  "timeout",
])

export function parseArgs(args: string[]): ParsedArgs {
  const positionals: string[] = []
  const flags = new Map<string, string | boolean>()

  let positionalOnly = false
  for (let index = 0; index < args.length; index++) {
    const value = args[index]
    if (!value) continue
    if (value === "--") {
      positionalOnly = true
      continue
    }
    if (!positionalOnly && (value === "-h" || value === "-v")) {
      const name = value === "-h" ? "help" : "version"
      if (flags.has(name)) throw new Error(`Option may only be specified once: ${value}`)
      flags.set(name, true)
      continue
    }
    if (positionalOnly || !value.startsWith("--")) {
      if (!positionalOnly && value.startsWith("-")) throw new Error(`Unknown option: ${value}`)
      positionals.push(value)
      continue
    }
    const option = value.slice(2)
    const separator = option.indexOf("=")
    const rawName = separator === -1 ? option : option.slice(0, separator)
    const inline = separator === -1 ? undefined : option.slice(separator + 1)
    if (!rawName) throw new Error(`Invalid option: ${value}`)
    if (!BOOLEAN_FLAGS.has(rawName) && !VALUE_FLAGS.has(rawName)) {
      throw new Error(`Unknown option: --${rawName}`)
    }
    if (flags.has(rawName)) throw new Error(`Option may only be specified once: --${rawName}`)
    if (inline !== undefined) {
      if (BOOLEAN_FLAGS.has(rawName)) {
        throw new Error(`--${rawName} is a boolean flag and does not accept a value`)
      }
      if (!inline) throw new Error(`Missing value for --${rawName}`)
      flags.set(rawName, inline)
    } else if (BOOLEAN_FLAGS.has(rawName)) {
      flags.set(rawName, true)
    } else {
      const next = args[index + 1]
      if (!next || next.startsWith("--") || next === "-h" || next === "-v") {
        throw new Error(`Missing value for --${rawName}`)
      }
      flags.set(rawName, next)
      index++
    }
  }
  return { positionals, flags }
}

const FLAGS_BY_COMMAND: Record<string, readonly string[]> = {
  start: [
    "cwd",
    "worktree",
    "worktree-name",
    "worktree-path",
    "base-ref",
    "model",
    "permission-mode",
    "bypass-permissions",
    "accept-development-channel-risk",
    "fresh",
    "replace",
    "json",
  ],
  send: ["timeout", "no-wait", "json"],
  wait: ["timeout", "json"],
  status: ["json"],
  list: ["json"],
  attach: [],
  allow: ["json"],
  deny: ["json"],
  stop: ["json"],
  doctor: ["json"],
  request: ["json"],
}

export function validateFlags(command: string, parsed: ParsedArgs): void {
  const allowed = new Set([...(FLAGS_BY_COMMAND[command] ?? []), "help", "version"])
  for (const name of parsed.flags.keys()) {
    if (!allowed.has(name)) throw new Error(`Unknown option for ${command}: --${name}`)
  }
}

const POSITIONAL_COUNTS: Record<string, readonly [minimum: number, maximum: number]> = {
  start: [1, 1],
  send: [1, Number.POSITIVE_INFINITY],
  wait: [2, 2],
  status: [0, 1],
  list: [0, 0],
  attach: [1, 1],
  allow: [2, 2],
  deny: [2, 2],
  stop: [1, 1],
  doctor: [0, 0],
  request: [2, 2],
}

export function validatePositionals(command: string, parsed: ParsedArgs): void {
  const expected = POSITIONAL_COUNTS[command]
  if (!expected) return
  const [minimum, maximum] = expected
  if (parsed.positionals.length < minimum || parsed.positionals.length > maximum) {
    const usage = HELP.split("\n").find((line) => line.startsWith(`  openclaude ${command}`))
    throw new Error(usage?.trimStart() ?? `Invalid arguments for ${command}`)
  }
}

function flag(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags.get(name)
  return typeof value === "string" ? value : undefined
}

function enabled(parsed: ParsedArgs, name: string): boolean {
  return parsed.flags.get(name) === true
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
    lines.push(
      "  limits: unavailable until this subscriber session completes its first API response",
    )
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

export function formatDoctor(report: Record<string, unknown>): string {
  const executables = (report.executables ?? {}) as Record<string, string | null>
  const versions = (report.versions ?? {}) as Record<string, string>
  const claude = (report.claude ?? {}) as {
    supported?: boolean
    auth?: { loggedIn?: boolean; authMethod?: unknown; subscriptionType?: unknown }
  }
  const runtime = (report.runtime ?? {}) as { path?: unknown; writable?: boolean }
  const issues = Array.isArray(report.issues) ? report.issues.map(String) : []
  const advisories = Array.isArray(report.advisories) ? report.advisories.map(String) : []
  const names = ["bun", "claude", "tmux", "git", "opencode", "omp"]
  const lines = names.map((name) => {
    const available = Boolean(executables[name])
    const marker = available ? "✓" : ["opencode", "omp"].includes(name) ? "○" : "✗"
    return `${marker} ${name}${versions[name] ? ` ${versions[name]}` : ""}`
  })
  lines.push(
    `${claude.supported ? "✓" : "✗"} Claude Code supported`,
    `${claude.auth?.loggedIn ? "✓" : "✗"} Claude Code authenticated${
      claude.auth?.subscriptionType ? ` (${String(claude.auth.subscriptionType)})` : ""
    }`,
    `${runtime.writable ? "✓" : "✗"} runtime writable${runtime.path ? `: ${String(runtime.path)}` : ""}`,
  )
  if (issues.length) {
    lines.push("", "Issues:", ...issues.map((issue) => `- ${issue}`))
  }
  if (advisories.length) {
    lines.push("", "Advisories:", ...advisories.map((advisory) => `- ${advisory}`))
  }
  return lines.join("\n")
}

export function blockingRequestExitCode(record: Pick<RequestRecord, "phase">): 0 | 1 | 2 {
  if (record.phase === "failed") return 1
  if (
    record.phase === "tool_call" ||
    record.phase === "completed" ||
    record.phase === "needs_input"
  ) {
    return 0
  }
  return 2
}

function markBlockingRequestResult(record: RequestRecord): void {
  const code = blockingRequestExitCode(record)
  if (code !== 0) process.exitCode = code
}

function printIncompleteRequestHint(worker: string, record: RequestRecord): void {
  if (blockingRequestExitCode(record) !== 2) return
  process.stdout.write(
    `Request still ${record.phase}; wait with: openclaude wait ${worker} ${record.id}\n`,
  )
}

async function version(): Promise<string> {
  const metadata = (await Bun.file(new URL("../package.json", import.meta.url)).json()) as {
    version?: unknown
  }
  if (typeof metadata.version !== "string" || !metadata.version) {
    throw new Error("Package version is unavailable")
  }
  return metadata.version
}

async function commandStart(parsed: ParsedArgs): Promise<WorkerSnapshot> {
  const id = required(parsed.positionals[0], "worker name")
  const mode = (flag(parsed, "worktree") ?? "current") as StartWorkerOptions["worktreeMode"]
  if (!mode || !["current", "external", "claude"].includes(mode)) {
    throw new Error("--worktree must be current, external, or claude")
  }
  const requestedPermission = enabled(parsed, "bypass-permissions")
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
    resume: !enabled(parsed, "fresh"),
    replace: enabled(parsed, "replace"),
    acceptDevelopmentChannelRisk: enabled(parsed, "accept-development-channel-risk"),
    ...(worktreeName ? { worktreeName } : {}),
    ...(worktreePath ? { externalWorktreePath: worktreePath } : {}),
    ...(baseRef ? { externalBaseRef: baseRef } : {}),
    ...(model ? { model } : {}),
    ...(requestedPermission
      ? {
          permissionMode: requestedPermission as NonNullable<StartWorkerOptions["permissionMode"]>,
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
  const worker = await workerSnapshot(id)
  if (!worker) throw new Error(`Unknown OpenClaude worker: ${id}`)
  const generation = worker.generation
  const record = await sendMessage(id, text, { expectedGeneration: generation })
  if (enabled(parsed, "no-wait")) return record
  return waitForRequest(id, record.id, {
    timeoutMs: timeoutSeconds(parsed) * 1_000,
    expectedGeneration: generation,
  })
}

async function main(): Promise<void> {
  const command = process.argv[2]
  const parsed = parseArgs(process.argv.slice(3))
  if (
    !command ||
    command === "help" ||
    command === "--help" ||
    command === "-h" ||
    enabled(parsed, "help")
  ) {
    process.stdout.write(`${HELP}\n`)
    return
  }
  if (
    command === "version" ||
    command === "--version" ||
    command === "-v" ||
    enabled(parsed, "version")
  ) {
    process.stdout.write(`${await version()}\n`)
    return
  }
  if (!Object.hasOwn(FLAGS_BY_COMMAND, command)) {
    throw new Error(`Unknown command: ${command}\n\n${HELP}`)
  }
  validateFlags(command, parsed)
  validatePositionals(command, parsed)
  const jsonOutput = enabled(parsed, "json")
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
      if (!enabled(parsed, "no-wait")) markBlockingRequestResult(record)
      if (!jsonOutput) {
        process.stdout.write(`${formatRequest(record)}\n`)
        if (!enabled(parsed, "no-wait")) {
          printIncompleteRequestHint(parsed.positionals[0] as string, record)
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
      markBlockingRequestResult(output as RequestRecord)
      if (!jsonOutput) {
        const record = output as RequestRecord
        process.stdout.write(`${formatRequest(record)}\n`)
        printIncompleteRequestHint(id, record)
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
          workers.length
            ? `${workers.map(formatWorker).join("\n\n")}\n`
            : "No OpenClaude workers found.\n",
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
          workers.length
            ? `${workers.map(formatWorker).join("\n\n")}\n`
            : "No OpenClaude workers found.\n",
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
      if (!jsonOutput) {
        process.stdout.write(
          `${command === "allow" ? "Allowed" : "Denied"} Claude permission ${requestId} for ${id}.\n`,
        )
        return
      }
      break
    }
    case "stop": {
      const id = required(parsed.positionals[0], "worker name")
      output = await stopWorker(id)
      if (!output) throw new Error(`Unknown OpenClaude worker: ${id}`)
      if (!jsonOutput) {
        process.stdout.write(
          `Stopped ${id}. Its worktree and saved Claude session were preserved.\n`,
        )
        return
      }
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
      return
    }
    case "doctor": {
      output = await doctor()
      if ((output as Record<string, unknown>).ok !== true) process.exitCode = 1
      if (!jsonOutput) {
        process.stdout.write(`${formatDoctor(output as Record<string, unknown>)}\n`)
        return
      }
      break
    }
    case "request": {
      output = await getRequest(
        required(parsed.positionals[0], "worker name"),
        required(parsed.positionals[1], "request id"),
      )
      if (!jsonOutput) {
        process.stdout.write(`${formatRequest(output as RequestRecord)}\n`)
        return
      }
      break
    }
    default:
      throw new Error(`Unknown command: ${command}\n\n${HELP}`)
  }

  process.stdout.write(
    `${jsonOutput || typeof output !== "string" ? JSON.stringify(output, null, 2) : output}\n`,
  )
}

if (import.meta.main) {
  main().catch((error) => {
    process.stderr.write(`openclaude: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  })
}
