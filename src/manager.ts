import { createHash } from "node:crypto"
import { constants, existsSync } from "node:fs"
import { access, mkdir, realpath, rm, unlink } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { waitForOnline } from "./client.js"
import { withWorkerLock } from "./runtime/lock.js"
import {
  assertGitRef,
  assertWorktreeName,
  atomicWriteJson,
  ensurePrivateDir,
  runtimeRoot,
  workerPaths,
  writePrivateText,
} from "./runtime/paths.js"
import {
  MISSING_ACTIVE_REQUEST_ERROR,
  reconcileActiveRequestFromHooks,
} from "./runtime/reconcile.js"
import {
  readRequest,
  readStatus,
  readWorkerState,
  workerSnapshot,
  writeRequest,
  writeWorkerState,
} from "./runtime/state.js"
import {
  PROTOCOL_VERSION,
  type RequestRecord,
  type StartWorkerOptions,
  type WorkerSnapshot,
  type WorkerState,
} from "./types.js"

function executable(name: string): string {
  const path = Bun.which(name)
  if (!path) throw new Error(`Required executable not found on PATH: ${name}`)
  return path
}

const MINIMUM_CLAUDE_VERSION = [2, 1, 211] as const
const MINIMUM_OPENCODE_VERSION = [1, 17, 18] as const
const MAXIMUM_OPENCODE_VERSION = [2, 0, 0] as const
const MINIMUM_OMP_VERSION = [17, 0, 5] as const
const MAXIMUM_OMP_VERSION = [18, 0, 0] as const

function compareVersion(left: readonly number[], right: readonly number[]): number {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const actual = left[index] ?? 0
    const expected = right[index] ?? 0
    if (actual !== expected) return actual < expected ? -1 : 1
  }
  return 0
}

function isSupportedVersion(
  output: string,
  minimumVersion: readonly number[],
  maximumVersion?: readonly number[],
): boolean {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(output.trim())
  if (!match) return false
  const version = match.slice(1).map(Number)
  return (
    compareVersion(version, minimumVersion) >= 0 &&
    (!maximumVersion || compareVersion(version, maximumVersion) < 0)
  )
}

export function isSupportedClaudeVersion(output: string): boolean {
  return isSupportedVersion(output, MINIMUM_CLAUDE_VERSION)
}

export function isSupportedOpenCodeVersion(output: string): boolean {
  return isSupportedVersion(output, MINIMUM_OPENCODE_VERSION, MAXIMUM_OPENCODE_VERSION)
}

export function isSupportedOmpVersion(output: string): boolean {
  return isSupportedVersion(output, MINIMUM_OMP_VERSION, MAXIMUM_OMP_VERSION)
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError")
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal)
}

async function abortableSleep(
  milliseconds: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!signal) {
    await Bun.sleep(milliseconds)
    return
  }
  throwIfAborted(signal)
  await new Promise<void>((resolve, reject) => {
    const completed = () => {
      signal.removeEventListener("abort", aborted)
      resolve()
    }
    const timeout = setTimeout(completed, milliseconds)
    const aborted = () => {
      clearTimeout(timeout)
      signal.removeEventListener("abort", aborted)
      reject(abortReason(signal))
    }
    signal.addEventListener("abort", aborted, { once: true })
    if (signal.aborted) aborted()
  })
}

async function assertClaudeVersion(): Promise<void> {
  const output = (await run([executable("claude"), "--version"])).stdout
  if (!isSupportedClaudeVersion(output)) {
    throw new Error(
      `Claude Code >=${MINIMUM_CLAUDE_VERSION.join(".")} is required for prompt-correlated hooks and customization-source isolation; found ${output}`,
    )
  }
}

async function run(argv: string[], cwd?: string): Promise<{ stdout: string; stderr: string }> {
  const child = Bun.spawn(argv, {
    ...(cwd ? { cwd } : {}),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (exitCode !== 0) {
    throw new Error(`${argv[0]} exited ${exitCode}: ${stderr.trim() || stdout.trim()}`)
  }
  return { stdout: stdout.trim(), stderr: stderr.trim() }
}

async function tmuxSessionExists(name: string): Promise<boolean> {
  const tmux = executable("tmux")
  const child = Bun.spawn([tmux, "has-session", "-t", `=${name}`], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (exitCode === 0) return true
  const detail = stderr.trim() || stdout.trim()
  if (tmuxSessionIsMissing(detail)) return false
  throw new Error(`${tmux} has-session exited ${exitCode}: ${detail || "unknown tmux error"}`)
}

function tmuxSessionIsMissing(detail: string): boolean {
  return /(?:can't find session|no server running on|no sessions?)(?::|\s|$)/i.test(detail)
}

interface OwnedTmuxSession {
  status: "owned"
  target: string
}

interface UnavailableTmuxSession {
  status: "missing" | "unowned"
}

type TmuxSessionOwnership = OwnedTmuxSession | UnavailableTmuxSession

/** Resolve an immutable tmux session id from a formatted session listing. */
export function exactTmuxSessionId(sessions: string, name: string): string | undefined {
  for (const line of sessions.split("\n")) {
    const separator = line.indexOf("\t")
    if (separator <= 0 || line.slice(separator + 1) !== name) continue
    const id = line.slice(0, separator)
    if (id.startsWith("$") && id.length > 1) return id
  }
  return undefined
}

function tmuxEnvironmentValue(environment: string, name: string): string | undefined {
  const prefix = `${name}=`
  return environment
    .split("\n")
    .find((line) => line.startsWith(prefix))
    ?.slice(prefix.length)
}

function tmuxEnvironmentIsOwned(
  environment: string,
  expected: { id: string; generation: string; home?: string },
): boolean {
  if (
    tmuxEnvironmentValue(environment, "OPENCLAUDE_WORKER_ID") !== expected.id ||
    tmuxEnvironmentValue(environment, "OPENCLAUDE_HOME") !== runtimeRoot(expected.home)
  ) {
    return false
  }
  const generation = tmuxEnvironmentValue(environment, "OPENCLAUDE_GENERATION")
  // Releases before the generation stamp already carried worker id + runtime
  // root. Accept that pair for upgrade compatibility; all new launches stamp
  // and require the exact generation.
  return generation === undefined || generation === expected.generation
}

async function exactTmuxTargetIsOwned(
  target: string,
  expected: { id: string; generation: string; home?: string },
): Promise<boolean> {
  try {
    const environment = (await run([executable("tmux"), "show-environment", "-t", target])).stdout
    return tmuxEnvironmentIsOwned(environment, expected)
  } catch (error) {
    if (error instanceof Error && tmuxSessionIsMissing(error.message)) return false
    throw error
  }
}

async function ownedTmuxSession(
  name: string,
  expected: { id: string; generation: string; home?: string },
): Promise<TmuxSessionOwnership> {
  const tmux = executable("tmux")
  let target: string | undefined
  try {
    target = (
      await run([tmux, "display-message", "-p", "-t", `=${name}`, "#{session_id}"])
    ).stdout.trim()
  } catch (error) {
    if (error instanceof Error && tmuxSessionIsMissing(error.message)) {
      return { status: "missing" }
    }
    throw error
  }
  if (!target) {
    // tmux 3.7 accepts the documented exact-name `=name` target but renders an
    // empty `#{session_id}`. Resolve the name from a complete listing instead,
    // then use only that immutable id for every ownership-sensitive action.
    try {
      target = exactTmuxSessionId(
        (await run([tmux, "list-sessions", "-F", "#{session_id}\t#{session_name}"])).stdout,
        name,
      )
    } catch (error) {
      if (error instanceof Error && tmuxSessionIsMissing(error.message)) {
        return { status: "missing" }
      }
      throw error
    }
  }
  if (!target) return { status: "missing" }

  let environment: string
  try {
    environment = (await run([tmux, "show-environment", "-t", target])).stdout
  } catch (error) {
    // The exact session id can disappear after display-message. Treat that as
    // the owned generation already being gone; never fall back to the reused
    // human-readable name.
    if (error instanceof Error && tmuxSessionIsMissing(error.message)) {
      return { status: "missing" }
    }
    throw error
  }
  if (!tmuxEnvironmentIsOwned(environment, expected)) {
    return { status: "unowned" }
  }
  return { status: "owned", target }
}

async function killTmuxSession(target: string): Promise<void> {
  const tmux = executable("tmux")
  const selector = target.startsWith("$") ? target : `=${target}`
  const child = Bun.spawn([tmux, "kill-session", "-t", selector], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (exitCode === 0) return
  const detail = stderr.trim() || stdout.trim()
  if (tmuxSessionIsMissing(detail)) return
  throw new Error(`${tmux} kill-session exited ${exitCode}: ${detail || "unknown tmux error"}`)
}

type StartupPrompt = "workspace_trust" | "development_channel"

interface StartupPromptConsent {
  acceptWorkspaceTrust?: boolean | undefined
  acceptDevelopmentChannelRisk?: boolean | undefined
}

function visibleStartupPrompt(text: string): StartupPrompt | undefined {
  if (
    /is this a project you created or one you trust|trust this folder/i.test(text) &&
    /yes, i trust/i.test(text)
  ) {
    return "workspace_trust"
  }
  if (
    text.includes("WARNING: Loading development channels") &&
    text.includes("Channels: server:openclaude") &&
    !/(trust this (?:folder|project)|mcp server)/i.test(text)
  ) {
    return "development_channel"
  }
  return undefined
}

export function startupPromptAction(
  text: string,
  consent: StartupPromptConsent,
): StartupPrompt | undefined {
  const prompt = visibleStartupPrompt(text)
  if (prompt === "workspace_trust" && consent.acceptWorkspaceTrust) return prompt
  if (prompt === "development_channel" && consent.acceptDevelopmentChannelRisk) return prompt
  return undefined
}

async function answerStartupPrompts(
  tmuxTarget: string,
  expected: { id: string; generation: string; home?: string },
  consent: StartupPromptConsent & { signal?: AbortSignal | undefined },
): Promise<{ workspaceTrustAccepted: boolean; developmentChannelAccepted: boolean }> {
  const tmux = executable("tmux")
  const deadline = Date.now() + 8_000
  const accepted = { workspaceTrustAccepted: false, developmentChannelAccepted: false }
  const capture = async () => (await run([tmux, "capture-pane", "-p", "-t", tmuxTarget])).stdout
  const stillShows = async (prompt: StartupPrompt) => {
    // Narrow the terminal race: never send a blind Enter based on an old
    // capture if Claude has already advanced to another prompt.
    await abortableSleep(100, consent.signal)
    return visibleStartupPrompt(await capture()) === prompt
  }
  do {
    throwIfAborted(consent.signal)
    try {
      const text = await capture()
      const prompt = visibleStartupPrompt(text)
      // A consent flag answers only its corresponding prompt. In particular,
      // Channel consent must never silently establish trust in a workspace.
      if (prompt && !startupPromptAction(text, consent)) return accepted
      if (prompt === "workspace_trust" && !accepted.workspaceTrustAccepted) {
        if (await stillShows(prompt)) {
          if (!(await exactTmuxTargetIsOwned(tmuxTarget, expected))) return accepted
          // The dialog defaults to "Yes, I trust this folder"; Enter confirms.
          await run([tmux, "send-keys", "-t", tmuxTarget, "Enter"])
          accepted.workspaceTrustAccepted = true
          await abortableSleep(150, consent.signal)
        }
        continue
      }
      if (prompt === "development_channel" && (await stillShows(prompt))) {
        if (!(await exactTmuxTargetIsOwned(tmuxTarget, expected))) return accepted
        await run([tmux, "send-keys", "-t", tmuxTarget, "Enter"])
        accepted.developmentChannelAccepted = true
        return accepted
      }
    } catch (error) {
      if (consent.signal?.aborted) throw error
      // The immutable tmux session id disappeared. A same-name replacement is
      // unrelated; stop prompt automation instead of ever falling back to the
      // reusable human-readable name.
      if (error instanceof Error && tmuxSessionIsMissing(error.message)) return accepted
      // Claude or its pane may still be initializing.
    }
    await abortableSleep(150, consent.signal)
  } while (Date.now() < deadline)
  return accepted
}

export function normalizeClaudeTools(tools: readonly string[] | undefined): string[] | undefined {
  if (tools === undefined) return undefined
  const normalized = tools.map((tool) => {
    const value = tool.trim()
    if (!value || value.includes(",")) {
      throw new Error("Claude tool names must be non-empty and cannot contain commas")
    }
    return value
  })
  return [...new Set(normalized)].sort()
}

export function claudeToolsArguments(tools: readonly string[] | undefined): string[] {
  const normalized = normalizeClaudeTools(tools)
  return normalized === undefined ? [] : ["--tools", normalized.join(",")]
}

const CLAUDE_SETTING_SOURCES = ["user", "project", "local"] as const

export function normalizeClaudeSettingSources(
  sources: readonly string[] | undefined,
): Array<(typeof CLAUDE_SETTING_SOURCES)[number]> | undefined {
  if (sources === undefined) return undefined
  const requested = new Set(sources)
  for (const source of requested) {
    if (!(CLAUDE_SETTING_SOURCES as readonly string[]).includes(source)) {
      throw new Error(`Unknown Claude setting source: ${source}`)
    }
  }
  return CLAUDE_SETTING_SOURCES.filter((source) => requested.has(source))
}

export function claudeSettingSourceArguments(sources: readonly string[] | undefined): string[] {
  const normalized = normalizeClaudeSettingSources(sources)
  return normalized === undefined ? [] : ["--setting-sources", normalized.join(",")]
}

function entryPath(name: "channel" | "hook" | "statusline"): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const extension = extname(fileURLToPath(import.meta.url)) === ".ts" ? ".ts" : ".js"
  return join(here, `${name}${extension}`)
}

function runtimeCommand(path: string): string {
  const bun = executable("bun")
  return `${shellQuote(bun)} ${shellQuote(path)}`
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

async function gitRoot(cwd: string): Promise<string> {
  return (await run([executable("git"), "rev-parse", "--show-toplevel"], cwd)).stdout
}

async function gitCommonDir(cwd: string): Promise<string> {
  const value = (await run([executable("git"), "rev-parse", "--git-common-dir"], cwd)).stdout
  return realpath(resolve(cwd, value))
}

async function registeredWorktrees(cwd: string): Promise<string[]> {
  const output = (await run([executable("git"), "worktree", "list", "--porcelain"], cwd)).stdout
  return Promise.all(
    output
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map(async (line) => {
        const path = line.slice("worktree ".length)
        try {
          return await realpath(path)
        } catch {
          return resolve(path)
        }
      }),
  )
}

async function externalBranchName(id: string): Promise<string> {
  const candidate = `openclaude-${id}`
  try {
    await run([executable("git"), "check-ref-format", "--branch", candidate])
    return candidate
  } catch {
    const slug =
      id
        .replace(/[^a-zA-Z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40) || "worker"
    const digest = createHash("sha256").update(id).digest("hex").slice(0, 8)
    return `openclaude-${slug}-${digest}`
  }
}

export async function prepareExternalWorktree(options: StartWorkerOptions): Promise<string> {
  const root = await gitRoot(options.cwd)
  const destination = resolve(
    options.externalWorktreePath ?? join(runtimeRoot(options.home), "worktrees", options.id),
  )
  try {
    await access(destination)
    const existingRoot = await gitRoot(destination)
    const [canonicalSource, canonicalExisting, canonicalDestination] = await Promise.all([
      realpath(root),
      realpath(existingRoot),
      realpath(destination),
    ])
    if (canonicalExisting !== canonicalDestination || canonicalDestination === canonicalSource) {
      throw new Error(
        `External worktree path exists but is not its own Git worktree: ${destination}`,
      )
    }
    if ((await gitCommonDir(root)) !== (await gitCommonDir(destination))) {
      throw new Error(`External worktree belongs to a different Git repository: ${destination}`)
    }
    if (!(await registeredWorktrees(root)).includes(canonicalDestination)) {
      throw new Error(
        `External worktree is not registered with the source repository: ${destination}`,
      )
    }
    return destination
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }

  if (options.externalWorktreePath) await mkdir(dirname(destination), { recursive: true })
  else await ensurePrivateDir(dirname(destination))
  const branch = await externalBranchName(options.id)
  const baseRef = assertGitRef(options.externalBaseRef ?? "HEAD")
  await run([executable("git"), "worktree", "add", "-b", branch, "--", destination, baseRef], root)
  return destination
}

async function failActiveRequest(
  state: WorkerState,
  home: string | undefined,
  reason: "worker_stopped" | "worker_restarted",
): Promise<void> {
  if (!state.active_request_id) return
  const activeRequestId = state.active_request_id
  let request: RequestRecord | undefined
  try {
    const reconciled = await reconcileActiveRequestFromHooks(state, home, {
      preserveWorkerPhase: true,
    })
    if (reconciled) {
      // A live Channel retains a missing-record pointer as a fail-closed
      // diagnostic. Retirement is the explicit recovery path, so clear that
      // otherwise-unrepairable pointer while preserving the durable error.
      if (state.error?.startsWith(`${MISSING_ACTIVE_REQUEST_ERROR}:`)) {
        delete state.active_request_id
      }
      return
    }
    request = await readRequest(state.id, activeRequestId, home)
  } catch (error) {
    if (
      !(error instanceof SyntaxError) &&
      !(error instanceof Error && error.message.includes("Request id must be"))
    ) {
      throw error
    }
    // The retired generation is already fenced. Corrupt or path-invalid
    // bookkeeping cannot be repaired by retrying the same shutdown forever;
    // clear the pointer so exact tmux cleanup and later restart can complete.
    state.error = `Discarded malformed active request ${activeRequestId} during ${reason}`
    delete state.active_request_id
    return
  }
  if (request && !["tool_call", "completed", "needs_input", "failed"].includes(request.phase)) {
    request.phase = "failed"
    request.error = reason
    request.replies.push({
      kind: "error",
      text:
        reason === "worker_stopped"
          ? "The OpenClaude worker was stopped before this request completed."
          : "The OpenClaude worker restarted before this request completed; the turn was not re-sent to avoid duplicate tool actions.",
      created_at: new Date().toISOString(),
    })
    await writeRequest(state.id, request, home)
  }
  delete state.active_request_id
}

function buildSettings(
  workerId: string,
  generation: string,
  home?: string,
): Record<string, unknown> {
  const hookCommand = runtimeCommand(entryPath("hook"))
  const commandHook = [{ hooks: [{ type: "command", command: hookCommand, timeout: 10 }] }]
  const toolHook = [
    { matcher: "*", hooks: [{ type: "command", command: hookCommand, timeout: 10 }] },
  ]
  return {
    statusLine: {
      type: "command",
      command: runtimeCommand(entryPath("statusline")),
      refreshInterval: 2,
    },
    hooks: {
      SessionStart: commandHook,
      PreToolUse: toolHook,
      PostToolUse: toolHook,
      PostToolUseFailure: toolHook,
      MessageDisplay: commandHook,
      Stop: commandHook,
      StopFailure: commandHook,
      Notification: commandHook,
      CwdChanged: commandHook,
      SessionEnd: commandHook,
    },
    env: {
      OPENCLAUDE_WORKER_ID: workerId,
      OPENCLAUDE_GENERATION: generation,
      OPENCLAUDE_HOME: runtimeRoot(home),
      ...(process.env.OPENCLAUDE_LOG_TOOL_INPUTS === "1"
        ? { OPENCLAUDE_LOG_TOOL_INPUTS: "1" }
        : {}),
    },
  }
}

async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(resolve(path))
  } catch {
    return resolve(path)
  }
}

export async function assertResumeCompatible(
  previous: WorkerState,
  options: StartWorkerOptions,
  mode = options.worktreeMode ?? "current",
): Promise<void> {
  if (options.resume === false || !previous.session_id) return
  const [previousCwd, requestedCwd] = await Promise.all([
    canonicalPath(previous.original_cwd),
    canonicalPath(options.cwd),
  ])
  const mismatches: string[] = []
  if (previousCwd !== requestedCwd) mismatches.push(`cwd ${previousCwd} -> ${requestedCwd}`)
  if (previous.worktree.mode !== mode) {
    mismatches.push(`worktree mode ${previous.worktree.mode} -> ${mode}`)
  }
  if (mode === "claude") {
    const previousName = previous.worktree.name ?? previous.id
    const requestedName = options.worktreeName ?? options.id
    if (previousName !== requestedName) {
      mismatches.push(`Claude worktree ${previousName} -> ${requestedName}`)
    }
  }
  if (mode === "external") {
    const previousPath = previous.worktree.path
      ? resolve(previous.worktree.path)
      : resolve(join(runtimeRoot(options.home), "worktrees", options.id))
    const requestedPath = resolve(
      options.externalWorktreePath ?? join(runtimeRoot(options.home), "worktrees", options.id),
    )
    if (previousPath !== requestedPath) {
      mismatches.push(`external worktree ${previousPath} -> ${requestedPath}`)
    }
  }
  if (previous.launch?.model !== options.model) {
    mismatches.push(`model ${previous.launch?.model ?? "default"} -> ${options.model ?? "default"}`)
  }
  if (previous.launch?.permission_mode !== options.permissionMode) {
    mismatches.push(
      `permission mode ${previous.launch?.permission_mode ?? "default"} -> ${options.permissionMode ?? "default"}`,
    )
  }
  const previousTools = normalizeClaudeTools(previous.launch?.tools)
  const requestedTools = normalizeClaudeTools(options.tools)
  if (JSON.stringify(previousTools) !== JSON.stringify(requestedTools)) {
    const label = (tools: string[] | undefined) =>
      tools === undefined ? "default" : tools.length ? tools.join(",") : "none"
    mismatches.push(`tools ${label(previousTools)} -> ${label(requestedTools)}`)
  }
  const previousStrictMcp = previous.launch?.strict_mcp_config === true
  const requestedStrictMcp = options.strictMcpConfig === true
  if (previousStrictMcp !== requestedStrictMcp) {
    mismatches.push(`strict MCP config ${previousStrictMcp} -> ${requestedStrictMcp}`)
  }
  const previousSettingSources = normalizeClaudeSettingSources(previous.launch?.setting_sources)
  const requestedSettingSources = normalizeClaudeSettingSources(options.settingSources)
  if (JSON.stringify(previousSettingSources) !== JSON.stringify(requestedSettingSources)) {
    const label = (sources: string[] | undefined) =>
      sources === undefined ? "default" : sources.length ? sources.join(",") : "none"
    mismatches.push(
      `setting sources ${label(previousSettingSources)} -> ${label(requestedSettingSources)}`,
    )
  }
  const previousDisableAutoMemory = previous.launch?.disable_auto_memory === true
  const requestedDisableAutoMemory = options.disableAutoMemory === true
  if (previousDisableAutoMemory !== requestedDisableAutoMemory) {
    mismatches.push(
      `disable auto-memory ${previousDisableAutoMemory} -> ${requestedDisableAutoMemory}`,
    )
  }
  if (previous.owner || options.owner) {
    const sameOwner =
      previous.owner?.kind === options.owner?.kind &&
      previous.owner?.provider_id === options.owner?.provider_id &&
      previous.owner?.session_id === options.owner?.session_id &&
      previous.owner?.agent === options.owner?.agent &&
      previous.owner?.model === options.owner?.model
    if (!sameOwner) mismatches.push("worker ownership changed")
  }
  if (mismatches.length) {
    throw new Error(
      `Worker ${options.id} cannot resume in a different launch context (${mismatches.join(
        "; ",
      )}). Start it with --fresh --replace to create a new Claude session.`,
    )
  }
}

export function assertExpectedPreviousGeneration(
  previous: WorkerState | undefined,
  options: Pick<StartWorkerOptions, "id" | "expectedPreviousGeneration">,
): void {
  if (options.expectedPreviousGeneration === undefined) return
  const matches =
    options.expectedPreviousGeneration === null
      ? previous === undefined
      : previous?.generation === options.expectedPreviousGeneration
  if (!matches) {
    throw new Error(
      `Worker ${options.id} changed before this start operation acquired its lifecycle lock`,
    )
  }
}

export class WorkerCleanupPendingError extends Error {
  constructor(
    readonly workerId: string,
    readonly generation: string,
    cause: unknown,
  ) {
    super(
      `Worker ${workerId} is fenced offline, but tmux cleanup for generation ${generation} remains pending: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    )
    this.name = "WorkerCleanupPendingError"
  }
}

function cleanupErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const CLEANUP_ATTEMPTS = 3

async function retryCleanup<T>(cleanup: () => Promise<T>): Promise<T> {
  let lastError: unknown
  for (let attempt = 1; attempt <= CLEANUP_ATTEMPTS; attempt++) {
    try {
      return await cleanup()
    } catch (error) {
      lastError = error
      if (attempt < CLEANUP_ATTEMPTS) await Bun.sleep(25 * attempt)
    }
  }
  throw lastError
}

async function beginPendingShutdownLocked(
  state: WorkerState,
  home: string | undefined,
  reason: "worker_stopped" | "worker_restarted",
  killTmux: boolean,
): Promise<void> {
  if (state.pending_shutdown) return
  const generation = state.generation
  const fenceGeneration = crypto.randomUUID()
  state.generation = fenceGeneration
  state.phase = "offline"
  state.pending_permissions = []
  delete state.channel_pid
  delete state.port
  state.last_seen_at = new Date().toISOString()
  state.pending_shutdown = {
    generation,
    fence_generation: fenceGeneration,
    tmux_session: state.tmux_session,
    reason,
    kill_tmux: killTmux,
    requested_at: new Date().toISOString(),
  }
  await writeWorkerState(state, home)
}

async function finishPendingShutdownLocked(
  state: WorkerState,
  home: string | undefined,
): Promise<void> {
  const pending = state.pending_shutdown
  if (!pending) return
  if (state.generation !== pending.fence_generation) {
    throw new Error(
      `Worker ${state.id} has an invalid pending shutdown fence (${pending.fence_generation} != ${state.generation})`,
    )
  }
  const cleanupErrors: unknown[] = []
  try {
    await failActiveRequest(state, home, pending.reason)
    // Persist request cleanup before tmux termination. If kill fails, clients
    // still see a terminal request while the fenced process awaits exact retry.
    await writeWorkerState(state, home)
  } catch (error) {
    cleanupErrors.push(error)
  }
  // A malformed request record or state-write failure must never keep a
  // fenced Claude process running native tools. Tmux containment is attempted
  // independently of bookkeeping and is idempotent on retry.
  try {
    if (pending.kill_tmux) {
      const ownership = await ownedTmuxSession(pending.tmux_session, {
        id: state.id,
        generation: pending.generation,
        ...(home ? { home } : {}),
      })
      if (ownership.status === "owned") await killTmuxSession(ownership.target)
    }
  } catch (error) {
    cleanupErrors.push(error)
  }
  if (!cleanupErrors.length) {
    delete state.pending_shutdown
    if (state.error?.startsWith("Worker cleanup pending:")) delete state.error
    try {
      await writeWorkerState(state, home)
      return
    } catch (error) {
      cleanupErrors.push(error)
    }
  }

  const cleanupError =
    cleanupErrors.length === 1
      ? cleanupErrors[0]
      : new AggregateError(cleanupErrors, cleanupErrors.map(cleanupErrorText).join("; "))
  try {
    state.pending_shutdown = {
      ...pending,
      last_error: cleanupErrorText(cleanupError),
    }
    state.error = `Worker cleanup pending: ${cleanupErrorText(cleanupError)}`
    // The first fence write is already durable. Preserve the retry marker even
    // when recording this latest diagnostic also encounters an I/O failure.
    await writeWorkerState(state, home)
  } catch (diagnosticError) {
    cleanupErrors.push(diagnosticError)
  }
  const failure =
    cleanupErrors.length === 1
      ? cleanupErrors[0]
      : new AggregateError(cleanupErrors, cleanupErrors.map(cleanupErrorText).join("; "))
  throw new WorkerCleanupPendingError(state.id, pending.generation, failure)
}

async function shutdownWorkerLocked(
  state: WorkerState,
  home: string | undefined,
  reason: "worker_stopped" | "worker_restarted",
  killTmux = true,
): Promise<void> {
  await beginPendingShutdownLocked(state, home, reason, killTmux)
  await finishPendingShutdownLocked(state, home)
}

async function fenceAbortedLaunch(
  state: WorkerState,
  home: string | undefined,
  killTmuxSession: boolean,
  relinquishTmuxName = false,
): Promise<void> {
  const latest = await readWorkerState(state.id, home)
  if (
    !latest ||
    (latest.generation !== state.generation &&
      latest.pending_shutdown?.generation !== state.generation)
  ) {
    return
  }
  if (relinquishTmuxName) {
    latest.tmux_session = `${latest.tmux_session}-failed-${state.generation.slice(0, 8)}`
  }
  await shutdownWorkerLocked(latest, home, "worker_stopped", killTmuxSession)
}

function throwWithCleanupFailure(reason: unknown, cleanupError: unknown): never {
  if (cleanupError instanceof WorkerCleanupPendingError) {
    // The generation fence and retry record are durable. Keep AbortSignal.reason
    // as the primary failure so host shutdown retains normal abort semantics.
    if (reason instanceof Error && !("cause" in reason)) {
      try {
        Object.defineProperty(reason, "cause", { value: cleanupError, configurable: true })
      } catch {
        // The durable state carries the cleanup diagnostic if the reason is frozen.
      }
    }
    throw reason
  }
  throw new AggregateError(
    [reason, cleanupError],
    "Worker startup was aborted before cleanup could be durably fenced",
    { cause: reason },
  )
}

export async function startWorker(options: StartWorkerOptions): Promise<WorkerSnapshot> {
  throwIfAborted(options.signal)
  const tools = normalizeClaudeTools(options.tools)
  const isOmpPicker = options.owner?.kind === "omp_picker"
  const isOmpAdvisor = isOmpPicker && options.owner?.agent === "advisor"
  const exposesOmpTool = isOmpPicker && !isOmpAdvisor
  if (exposesOmpTool && (tools === undefined || tools.length > 0)) {
    throw new Error(
      "OMP host-tool capture workers must explicitly disable every Claude native tool",
    )
  }
  await assertClaudeVersion()
  throwIfAborted(options.signal)
  const paths = workerPaths(options.id, options.home)
  await ensurePrivateDir(paths.dir)
  await ensurePrivateDir(paths.requests)
  const mode = options.worktreeMode ?? "current"
  const prepared = await withWorkerLock(
    options.id,
    async () => {
      throwIfAborted(options.signal)
      let previous = await readWorkerState(options.id, options.home)
      assertExpectedPreviousGeneration(previous, options)
      if (previous?.pending_shutdown) {
        const pendingState = previous
        await retryCleanup(() => finishPendingShutdownLocked(pendingState, options.home))
        previous = await readWorkerState(options.id, options.home)
      }
      if (previous) await assertResumeCompatible(previous, options, mode)
      const tmuxSession = previous?.tmux_session ?? `openclaude-${options.id}`
      let running = await tmuxSessionExists(tmuxSession)
      let runningTarget: string | undefined
      throwIfAborted(options.signal)
      if (running && !previous) {
        throw new Error(
          `tmux session ${tmuxSession} already exists but is not owned by OpenClaude; choose another worker name`,
        )
      }
      if (running && previous) {
        const ownership = await ownedTmuxSession(tmuxSession, {
          id: previous.id,
          generation: previous.generation,
          ...(options.home ? { home: options.home } : {}),
        })
        if (ownership.status === "owned") {
          runningTarget = ownership.target
        } else if (ownership.status === "unowned") {
          throw new Error(
            `tmux session ${tmuxSession} already exists but is not owned by OpenClaude; choose another worker name`,
          )
        } else {
          running = false
        }
      }
      if (running && !options.replace) {
        if (!previous) throw new Error(`Worker ${options.id} state disappeared during startup`)
        if (options.resume === false) {
          throw new Error(`Worker ${options.id} is already running; use --fresh with --replace`)
        }
        if (
          previous?.phase === "starting" &&
          (options.acceptWorkspaceTrust ||
            (options.acceptDevelopmentChannelRisk && !previous.development_channel_consent_at))
        ) {
          if (!runningTarget) {
            throw new Error(`tmux session ${tmuxSession} disappeared during startup`)
          }
          const accepted = await answerStartupPrompts(
            runningTarget,
            {
              id: previous.id,
              generation: previous.generation,
              ...(options.home ? { home: options.home } : {}),
            },
            {
              acceptWorkspaceTrust: options.acceptWorkspaceTrust,
              acceptDevelopmentChannelRisk:
                options.acceptDevelopmentChannelRisk && !previous.development_channel_consent_at,
              signal: options.signal,
            },
          )
          if (accepted.developmentChannelAccepted) {
            previous.development_channel_consent_at = new Date().toISOString()
            await writeWorkerState(previous, options.home)
          }
        }
        const snapshot = await workerSnapshot(options.id, options.home)
        if (previous.phase !== "starting" && !snapshot?.online) {
          throw new Error(
            `Worker ${options.id} still has a live tmux session, but its Channel bridge is offline. Inspect it with ${attachCommand(previous)}, then restart it with --replace to resume the same Claude session.`,
          )
        }
        return { tmuxSession, launched: false, generation: previous?.generation }
      }

      if (previous) {
        const previousState = previous
        await retryCleanup(() =>
          shutdownWorkerLocked(previousState, options.home, "worker_restarted"),
        )
      }
      if (options.resume === false) {
        await unlink(paths.status).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error
        })
        // A fresh launch starts a new Claude session, so prior request records
        // (including a durable failure) can never belong to it. Removing them
        // lets a content-derived picker request id be re-admitted instead of
        // replaying a cached failed reply forever.
        await rm(paths.requests, { recursive: true, force: true })
      }

      let launchCwd = resolve(options.cwd)
      if (mode === "external") launchCwd = await prepareExternalWorktree(options)
      if (mode === "claude") await gitRoot(launchCwd)
      throwIfAborted(options.signal)

      const settingSources = normalizeClaudeSettingSources(options.settingSources)

      const now = new Date().toISOString()
      const state: WorkerState = {
        protocol_version: PROTOCOL_VERSION,
        generation: crypto.randomUUID(),
        id: options.id,
        phase: "starting",
        session_id:
          options.resume !== false && previous?.session_id
            ? previous.session_id
            : crypto.randomUUID(),
        tmux_session: tmuxSession,
        cwd: launchCwd,
        original_cwd: resolve(options.cwd),
        worktree: {
          mode,
          ...(options.worktreeName ? { name: options.worktreeName } : {}),
          ...(mode === "external" ? { path: launchCwd } : {}),
        },
        created_at: previous?.created_at ?? now,
        updated_at: now,
        ...(options.resume !== false && previous?.last_completed_prompt_id
          ? { last_completed_prompt_id: previous.last_completed_prompt_id }
          : {}),
        pending_permissions: [],
        ...(options.owner ? { owner: options.owner } : {}),
        ...(options.resume !== false && previous?.picker_cursor
          ? { picker_cursor: previous.picker_cursor }
          : {}),
        launch: {
          ...(options.model ? { model: options.model } : {}),
          ...(options.permissionMode ? { permission_mode: options.permissionMode } : {}),
          ...(tools !== undefined ? { tools } : {}),
          ...(options.strictMcpConfig ? { strict_mcp_config: true } : {}),
          ...(settingSources !== undefined ? { setting_sources: settingSources } : {}),
          ...(options.disableAutoMemory ? { disable_auto_memory: true } : {}),
        },
      }
      await writeWorkerState(state, options.home)

      let launchAttempted = false
      try {
        const token =
          crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "")
        await writePrivateText(paths.token, `${token}\n`)
        const bypass = options.permissionMode === "bypass"
        await atomicWriteJson(paths.mcp, {
          mcpServers: {
            openclaude: {
              type: "stdio",
              command: executable("bun"),
              args: [entryPath("channel")],
              env: {
                OPENCLAUDE_WORKER_ID: options.id,
                OPENCLAUDE_HOME: runtimeRoot(options.home),
                OPENCLAUDE_GENERATION: state.generation,
                OPENCLAUDE_PERMISSION_RELAY: bypass ? "0" : "1",
                ...(exposesOmpTool ? { OPENCLAUDE_HOST_TOOL_CAPTURE: "1" } : {}),
              },
              alwaysLoad: true,
            },
          },
        })
        await atomicWriteJson(
          paths.settings,
          buildSettings(options.id, state.generation, options.home),
        )

        const allowedTools = [
          "mcp__openclaude__reply",
          ...(exposesOmpTool ? ["mcp__openclaude__omp_tool"] : []),
          ...(isOmpAdvisor ? (tools ?? []) : []),
        ].filter((tool, index, all) => all.indexOf(tool) === index)
        const claudeArgs = [
          executable("claude"),
          "--name",
          `openclaude:${options.id}`,
          "--mcp-config",
          paths.mcp,
          "--settings",
          paths.settings,
          "--allowedTools",
          allowedTools.join(","),
        ]
        const shouldResume = options.resume !== false && Boolean(previous?.session_id)
        if (shouldResume) claudeArgs.push("--resume", state.session_id)
        else claudeArgs.push("--session-id", state.session_id)
        if (options.model) claudeArgs.push("--model", options.model)
        claudeArgs.push(...claudeToolsArguments(tools))
        claudeArgs.push(...claudeSettingSourceArguments(settingSources))
        if (options.strictMcpConfig) claudeArgs.push("--strict-mcp-config")
        if (bypass) claudeArgs.push("--dangerously-skip-permissions")
        else if (options.permissionMode) {
          claudeArgs.push("--permission-mode", options.permissionMode)
        }
        if (mode === "claude" && !shouldResume) {
          claudeArgs.push(`--worktree=${assertWorktreeName(options.worktreeName ?? options.id)}`)
        }
        claudeArgs.push("--dangerously-load-development-channels", "server:openclaude")

        const tmuxArgs = [
          executable("tmux"),
          "new-session",
          "-d",
          "-s",
          tmuxSession,
          "-c",
          launchCwd,
          "-e",
          `OPENCLAUDE_WORKER_ID=${options.id}`,
          "-e",
          `OPENCLAUDE_HOME=${runtimeRoot(options.home)}`,
          "-e",
          `OPENCLAUDE_GENERATION=${state.generation}`,
          ...(options.disableAutoMemory ? ["-e", "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1"] : []),
          ...claudeArgs,
        ]
        throwIfAborted(options.signal)
        await run(tmuxArgs)
        // Only a successful tmux new-session establishes ownership. In
        // particular, never clean up a same-name session when tmux rejected
        // our launch as a duplicate.
        launchAttempted = true
        const launchedOwnership = await ownedTmuxSession(tmuxSession, {
          id: state.id,
          generation: state.generation,
          ...(options.home ? { home: options.home } : {}),
        })
        if (launchedOwnership.status !== "owned") {
          throw new Error(
            launchedOwnership.status === "missing"
              ? `tmux session ${tmuxSession} disappeared immediately after launch`
              : `tmux session ${tmuxSession} changed ownership immediately after launch`,
          )
        }
        throwIfAborted(options.signal)
        if (options.acceptWorkspaceTrust || options.acceptDevelopmentChannelRisk) {
          const accepted = await answerStartupPrompts(
            launchedOwnership.target,
            {
              id: state.id,
              generation: state.generation,
              ...(options.home ? { home: options.home } : {}),
            },
            {
              acceptWorkspaceTrust: options.acceptWorkspaceTrust,
              acceptDevelopmentChannelRisk: options.acceptDevelopmentChannelRisk,
              signal: options.signal,
            },
          )
          if (accepted.developmentChannelAccepted) {
            state.development_channel_consent_at = new Date().toISOString()
            await writeWorkerState(state, options.home)
          }
        }
      } catch (error) {
        if (options.signal?.aborted) {
          const reason = abortReason(options.signal)
          try {
            await retryCleanup(() =>
              fenceAbortedLaunch(state, options.home, launchAttempted, !launchAttempted),
            )
          } catch (cleanupError) {
            throwWithCleanupFailure(reason, cleanupError)
          }
          throw reason
        }
        if (launchAttempted) {
          try {
            await retryCleanup(() => fenceAbortedLaunch(state, options.home, true))
          } catch (cleanupError) {
            throwWithCleanupFailure(error, cleanupError)
          }
          throw error
        }
        // `has-session` and `new-session` cannot be atomic. If another process
        // wins that name between them, tmux rejects our launch and the live
        // session is not ours. Retain the failed worker metadata for diagnosis
        // and resume identity, but move it onto a generation-specific unused
        // name so a later start/stop can never adopt or kill the raced session.
        state.tmux_session = `${tmuxSession}-failed-${state.generation.slice(0, 8)}`
        state.phase = "error"
        state.error = error instanceof Error ? error.message : String(error)
        await writeWorkerState(state, options.home)
        throw error
      }
      return { tmuxSession, launched: true, generation: state.generation }
    },
    {
      ...(options.home ? { home: options.home } : {}),
      timeoutMs: 45_000,
      ...(options.signal ? { signal: options.signal } : {}),
    },
  )

  try {
    const snapshot = await waitForOnline(options.id, {
      // Explicit unattended startup may answer workspace trust and the Channel
      // warning before connecting; allow margin for either prompt.
      timeoutMs:
        options.acceptWorkspaceTrust || options.acceptDevelopmentChannelRisk ? 12_000 : 250,
      ...(options.home ? { home: options.home } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    })
    throwIfAborted(options.signal)
    if (!snapshot) throw new Error(`Worker state disappeared after launch: ${options.id}`)
    if (!prepared.generation || snapshot.generation !== prepared.generation) {
      throw new Error(`Worker ${options.id} was stopped or replaced while it was starting`)
    }
    if (!snapshot.online) {
      const tmuxStillRunning = await tmuxSessionExists(prepared.tmuxSession)
      throwIfAborted(options.signal)
      if (!tmuxStillRunning) {
        const launchGeneration = prepared.generation
        if (snapshot.generation === launchGeneration) {
          await withWorkerLock(
            options.id,
            async () => {
              const latest = await readWorkerState(options.id, options.home)
              if (!latest || latest.generation !== launchGeneration) return
              latest.phase = "error"
              latest.error = "Claude exited before the OpenClaude Channel bridge came online"
              await writeWorkerState(latest, options.home)
            },
            options.home ? { home: options.home } : {},
          )
          throwIfAborted(options.signal)
          throw new Error(`Claude exited before worker ${options.id} came online`)
        }
        throw new Error(`Worker ${options.id} was stopped or replaced while it was starting`)
      }
    }
    throwIfAborted(options.signal)
    return snapshot
  } catch (error) {
    if (options.signal?.aborted && prepared.launched && prepared.generation) {
      const reason = abortReason(options.signal)
      try {
        await retryCleanup(() => stopWorker(options.id, options.home, prepared.generation))
      } catch (cleanupError) {
        throwWithCleanupFailure(reason, cleanupError)
      }
      throw reason
    }
    throw error
  }
}

export async function stopWorker(
  id: string,
  home?: string,
  expectedGeneration?: string,
): Promise<WorkerSnapshot | undefined> {
  return withWorkerLock(
    id,
    async () => {
      const state = await readWorkerState(id, home)
      if (!state) return undefined
      if (
        expectedGeneration &&
        state.generation !== expectedGeneration &&
        state.pending_shutdown?.generation !== expectedGeneration
      ) {
        return undefined
      }
      await retryCleanup(() => shutdownWorkerLocked(state, home, "worker_stopped"))
      // Capture the fenced state while the lifecycle lock is still held. A
      // replacement may launch immediately after release, but callers must
      // never receive that newer generation as the result of this stop.
      return workerSnapshot(id, home)
    },
    home ? { home, timeoutMs: 45_000 } : { timeoutMs: 45_000 },
  )
}

export function attachCommand(snapshot: Pick<WorkerState, "tmux_session">): string {
  return `tmux attach -t ${shellQuote(snapshot.tmux_session)}`
}

const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const
export type ClaudeEffort = (typeof EFFORT_LEVELS)[number]

export function isClaudeEffort(value: string): value is ClaudeEffort {
  return (EFFORT_LEVELS as readonly string[]).includes(value)
}

/**
 * Set a live worker's Claude Code thinking effort with the `/effort` slash
 * command. It is typed into the worker's tmux pane rather than sent through the
 * Channel: `/effort` runs locally and never produces a Channel reply or Stop
 * hook, so delivering it as a turn would leave the request dangling and block
 * the worker. Effort is session state, so this is a no-op when the level
 * already matches. Returns whether the level was observed to take within the
 * poll window so callers can fail before dispatch rather than use stale effort.
 */
export async function setWorkerEffort(
  id: string,
  level: ClaudeEffort,
  home?: string,
  expectedGeneration?: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const lockOptions = home
    ? { home, timeoutMs: 10_000, ...(signal ? { signal } : {}) }
    : { timeoutMs: 10_000, ...(signal ? { signal } : {}) }
  let boundGeneration: string | undefined
  const prepared = await withWorkerLock(
    id,
    async () => {
      throwIfAborted(signal)
      const snapshot = await workerSnapshot(id, home)
      if (
        !snapshot?.online ||
        (expectedGeneration !== undefined && snapshot.generation !== expectedGeneration)
      ) {
        return "unavailable" as const
      }
      boundGeneration = snapshot.generation
      if (snapshot.status?.effort?.level === level) return "applied" as const
      const ownership = await ownedTmuxSession(snapshot.tmux_session, {
        id,
        generation: snapshot.generation,
        ...(home ? { home } : {}),
      })
      if (ownership.status !== "owned") return "unavailable" as const
      throwIfAborted(signal)
      const tmux = executable("tmux")
      // The lifecycle lock keeps this tmux target bound to the exact generation
      // through both keystrokes. Release it before polling: Claude's status-line
      // writer needs the same lock to publish the new effort.
      await run([tmux, "send-keys", "-t", ownership.target, "-l", `/effort ${level}`])
      await run([tmux, "send-keys", "-t", ownership.target, "Enter"])
      return "sent" as const
    },
    lockOptions,
  )
  if (prepared === "applied") return true
  if (prepared === "unavailable") return false
  if (!boundGeneration) return false

  const deadline = Date.now() + 4_000
  do {
    await abortableSleep(200, signal)
    const observed = await withWorkerLock(
      id,
      async () => {
        throwIfAborted(signal)
        const state = await readWorkerState(id, home)
        if (!state || state.generation !== boundGeneration) {
          return "changed" as const
        }
        return (await readStatus(id, home))?.effort?.level === level
          ? ("applied" as const)
          : ("pending" as const)
      },
      lockOptions,
    )
    if (observed === "applied") return true
    if (observed === "changed") return false
  } while (Date.now() < deadline)
  return false
}

const OMP_PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
const OMP_WINDOWS_RESERVED_PROFILE = /^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\..*)?$/i

function normalizeOmpProfile(rawProfile: string | undefined): string | undefined {
  const profile = rawProfile?.trim()
  const namedProfile = !profile || profile === "default" ? undefined : profile
  if (
    namedProfile &&
    (namedProfile === "." ||
      namedProfile === ".." ||
      namedProfile.endsWith(".") ||
      !OMP_PROFILE_NAME_PATTERN.test(namedProfile) ||
      OMP_WINDOWS_RESERVED_PROFILE.test(namedProfile))
  ) {
    throw new Error(`Invalid OMP profile: ${rawProfile}`)
  }
  return namedProfile
}

interface OmpDirectoryResolution {
  profile: string | undefined
  agentDirectory: string
  defaultAgentDirectory: string
}

function resolveOmpDirectories(
  environment: Readonly<Record<string, string | undefined>>,
  userHome: string,
): OmpDirectoryResolution {
  const rawProfile =
    environment.OMP_PROFILE !== undefined ? environment.OMP_PROFILE : environment.PI_PROFILE
  const profile = normalizeOmpProfile(rawProfile)
  const configRoot = join(userHome, environment.PI_CONFIG_DIR || ".omp")
  const profileRoot = profile ? join(configRoot, "profiles", profile) : configRoot
  const defaultAgentDirectory = join(profileRoot, "agent")
  if (profile) {
    return { profile, agentDirectory: defaultAgentDirectory, defaultAgentDirectory }
  }

  let override = environment.PI_CODING_AGENT_DIR
  // A parent OMP process exports its named profile's derived agent directory.
  // When OMP_PROFILE explicitly selects default, that inherited legacy value
  // must not drag the child back into PI_PROFILE's storage.
  let legacyProfile: string | undefined
  try {
    legacyProfile = normalizeOmpProfile(environment.PI_PROFILE)
  } catch {
    legacyProfile = undefined
  }
  if (
    override &&
    legacyProfile &&
    override === join(configRoot, "profiles", legacyProfile, "agent")
  ) {
    override = undefined
  }
  return {
    profile,
    agentDirectory: override ? resolve(override) : defaultAgentDirectory,
    defaultAgentDirectory,
  }
}

export function ompAgentDirectory(
  environment: Readonly<Record<string, string | undefined>> = process.env,
  userHome = homedir(),
): string {
  return resolveOmpDirectories(environment, userHome).agentDirectory
}

export interface OmpDatabasePathOptions {
  platform?: NodeJS.Platform
  exists?: (path: string) => boolean
}

/** Resolve OMP 17.x's active auth/settings database, including XDG migration. */
export function ompAgentDatabasePath(
  environment: Readonly<Record<string, string | undefined>> = process.env,
  userHome = homedir(),
  options: OmpDatabasePathOptions = {},
): string {
  const directories = resolveOmpDirectories(environment, userHome)
  const platform = options.platform ?? process.platform
  const pathExists = options.exists ?? existsSync
  const xdgDataHome = environment.XDG_DATA_HOME
  if (
    (platform === "linux" || platform === "darwin") &&
    directories.agentDirectory === directories.defaultAgentDirectory &&
    xdgDataHome
  ) {
    const appRoot = join(xdgDataHome, "omp")
    const xdgRoot = directories.profile ? join(appRoot, "profiles", directories.profile) : appRoot
    try {
      if (pathExists(xdgRoot)) return join(xdgRoot, "agent.db")
    } catch {
      // OMP falls back to its config tree when the XDG path is unreadable.
    }
  }
  return join(directories.agentDirectory, "agent.db")
}

async function ompAnthropicCredentialAdvisory(): Promise<string | undefined> {
  const database = ompAgentDatabasePath()
  try {
    await access(database, constants.R_OK)
  } catch {
    return undefined
  }
  try {
    const { Database } = await import("bun:sqlite")
    const handle = new Database(database, { readonly: true })
    try {
      const credential = handle
        .query(
          "SELECT 1 AS present FROM auth_credentials WHERE provider = ? AND disabled_cause IS NULL LIMIT 1",
        )
        .get("anthropic")
      if (credential) {
        return `omp stores active Anthropic credentials in ${database}; its built-in subscription login impersonates the Claude Code client. OpenClaude never uses those credentials. Consider disabling omp's anthropic provider (settings disabledProviders: [anthropic]) so subscription traffic flows only through the real Claude Code CLI.`
      }
    } finally {
      handle.close()
    }
  } catch {
    // Advisory only: an unreadable or missing table is not a finding.
  }
  return undefined
}

export async function doctor(): Promise<Record<string, unknown>> {
  const executables: Record<string, string | null> = {}
  const versions: Record<string, string> = {}
  const issues: string[] = []
  const advisories: string[] = []
  for (const name of ["bun", "claude", "tmux", "git"]) {
    executables[name] = Bun.which(name) ?? null
    if (!executables[name]) issues.push(`Required executable not found on PATH: ${name}`)
  }
  // Host harnesses are optional: the standalone CLI works without either.
  for (const name of ["opencode", "omp"]) {
    executables[name] = Bun.which(name) ?? null
  }
  if (!executables.opencode && !executables.omp) {
    advisories.push(
      "No host harness (opencode or omp) found on PATH; only the standalone CLI is usable.",
    )
  }
  if (executables.omp) {
    try {
      const advisory = await ompAnthropicCredentialAdvisory()
      if (advisory) advisories.push(advisory)
    } catch (error) {
      issues.push(
        `omp profile configuration is invalid: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  const versionArgs: Record<string, string[]> = {
    bun: ["--version"],
    claude: ["--version"],
    tmux: ["-V"],
    git: ["--version"],
    opencode: ["--version"],
    omp: ["--version"],
  }
  for (const [name, path] of Object.entries(executables)) {
    if (!path) continue
    try {
      versions[name] = (await run([path, ...(versionArgs[name] ?? ["--version"])])).stdout
    } catch (error) {
      issues.push(
        `${name} version check failed: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }

  const claude: Record<string, unknown> = {
    supported: versions.claude ? isSupportedClaudeVersion(versions.claude) : false,
  }
  if (versions.claude && !claude.supported) {
    issues.push(
      `Claude Code >=${MINIMUM_CLAUDE_VERSION.join(".")} is required; found ${versions.claude}`,
    )
  }

  const hosts: Record<"opencode" | "omp", { installed: boolean; supported: boolean }> = {
    opencode: {
      installed: Boolean(executables.opencode),
      supported: versions.opencode ? isSupportedOpenCodeVersion(versions.opencode) : false,
    },
    omp: {
      installed: Boolean(executables.omp),
      supported: versions.omp ? isSupportedOmpVersion(versions.omp) : false,
    },
  }
  if (versions.opencode && !hosts.opencode.supported) {
    issues.push(
      `OpenCode >=${MINIMUM_OPENCODE_VERSION.join(".")} and <${MAXIMUM_OPENCODE_VERSION[0]} is required; found ${versions.opencode}`,
    )
  }
  if (versions.omp && !hosts.omp.supported) {
    issues.push(
      `omp >=${MINIMUM_OMP_VERSION.join(".")} and <${MAXIMUM_OMP_VERSION[0]} is required; found ${versions.omp}`,
    )
  }
  if (executables.claude) {
    try {
      const auth = JSON.parse((await run([executables.claude, "auth", "status"])).stdout) as Record<
        string,
        unknown
      >
      claude.auth = {
        loggedIn: auth.loggedIn,
        authMethod: auth.authMethod,
        subscriptionType: auth.subscriptionType,
      }
      if (auth.loggedIn !== true) issues.push("Claude Code is not authenticated")
    } catch (error) {
      claude.auth_error = error instanceof Error ? error.message : String(error)
      issues.push(`Claude authentication check failed: ${String(claude.auth_error)}`)
    }
  }

  const root = runtimeRoot()
  const runtime: Record<string, unknown> = { path: root, writable: false }
  try {
    await ensurePrivateDir(root)
    await access(root, constants.R_OK | constants.W_OK)
    runtime.writable = true
  } catch (error) {
    runtime.error = error instanceof Error ? error.message : String(error)
    issues.push(`OpenClaude runtime is not readable and writable: ${root}`)
  }

  return {
    ok: issues.length === 0,
    executables,
    versions,
    claude,
    hosts,
    runtime,
    issues,
    advisories,
  }
}
