import { createHash } from "node:crypto"
import { constants } from "node:fs"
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
  readRequest,
  readStatus,
  readWorkerState,
  workerSnapshot,
  writeRequest,
  writeWorkerState,
} from "./runtime/state.js"
import {
  PROTOCOL_VERSION,
  type StartWorkerOptions,
  type WorkerSnapshot,
  type WorkerState,
} from "./types.js"

function executable(name: string): string {
  const path = Bun.which(name)
  if (!path) throw new Error(`Required executable not found on PATH: ${name}`)
  return path
}

const MINIMUM_CLAUDE_VERSION = [2, 1, 196] as const

export function isSupportedClaudeVersion(output: string): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(output.trim())
  if (!match) return false
  const version = match.slice(1).map(Number)
  for (let index = 0; index < MINIMUM_CLAUDE_VERSION.length; index++) {
    const actual = version[index] ?? 0
    const minimum = MINIMUM_CLAUDE_VERSION[index] ?? 0
    if (actual !== minimum) return actual > minimum
  }
  return true
}

async function assertClaudeVersion(): Promise<void> {
  const output = (await run([executable("claude"), "--version"])).stdout
  if (!isSupportedClaudeVersion(output)) {
    throw new Error(
      `Claude Code >=${MINIMUM_CLAUDE_VERSION.join(".")} is required for prompt-correlated hooks; found ${output}`,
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
    stdout: "ignore",
    stderr: "ignore",
  })
  return (await child.exited) === 0
}

async function acceptDevelopmentChannelRisk(tmuxSession: string): Promise<boolean> {
  const tmux = executable("tmux")
  const deadline = Date.now() + 8_000
  // A fresh worker in a folder Claude has not seen shows the workspace-trust
  // dialog first; it blocks before the development-channel warning ever
  // appears, so an unattended worker must accept it. Bypass-permission workers
  // already run with --dangerously-skip-permissions in this exact folder, so
  // accepting trust for it grants nothing the caller has not already consented
  // to. Named workers only reach here when they explicitly opted into
  // unattended consent (options.acceptDevelopmentChannelRisk).
  let trustAccepted = false
  const capture = async () => (await run([tmux, "capture-pane", "-p", "-t", tmuxSession])).stdout
  const stillShows = async (visible: (text: string) => boolean) => {
    // Narrow the terminal race: never send a blind Enter based on an old
    // capture if Claude has already advanced to another prompt.
    await Bun.sleep(100)
    return visible(await capture())
  }
  const trustPromptIsVisible = (text: string) =>
    /is this a project you created or one you trust|trust this folder/i.test(text) &&
    /yes, i trust/i.test(text)
  const warningIsVisible = (text: string) =>
    text.includes("WARNING: Loading development channels") &&
    text.includes("Channels: server:openclaude") &&
    !/(trust this (?:folder|project)|mcp server)/i.test(text)
  do {
    try {
      const text = await capture()
      if (!trustAccepted && trustPromptIsVisible(text)) {
        if (await stillShows(trustPromptIsVisible)) {
          // The dialog defaults to "Yes, I trust this folder"; Enter confirms.
          await run([tmux, "send-keys", "-t", tmuxSession, "Enter"])
          trustAccepted = true
          await Bun.sleep(150)
        }
        continue
      }
      if (warningIsVisible(text) && (await stillShows(warningIsVisible))) {
        await run([tmux, "send-keys", "-t", tmuxSession, "Enter"])
        return true
      }
    } catch {
      // Claude or its pane may still be initializing.
    }
    await Bun.sleep(150)
  } while (Date.now() < deadline)
  return false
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
  const request = await readRequest(state.id, state.active_request_id, home)
  if (request && !["completed", "needs_input", "failed"].includes(request.phase)) {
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
  if (previous.launch) {
    if (previous.launch.model !== options.model) {
      mismatches.push(
        `model ${previous.launch.model ?? "default"} -> ${options.model ?? "default"}`,
      )
    }
    if (previous.launch.permission_mode !== options.permissionMode) {
      mismatches.push(
        `permission mode ${previous.launch.permission_mode ?? "default"} -> ${options.permissionMode ?? "default"}`,
      )
    }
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

export async function startWorker(options: StartWorkerOptions): Promise<WorkerSnapshot> {
  await assertClaudeVersion()
  const paths = workerPaths(options.id, options.home)
  await ensurePrivateDir(paths.dir)
  await ensurePrivateDir(paths.requests)
  const mode = options.worktreeMode ?? "current"
  const prepared = await withWorkerLock(
    options.id,
    async () => {
      const previous = await readWorkerState(options.id, options.home)
      assertExpectedPreviousGeneration(previous, options)
      if (previous) await assertResumeCompatible(previous, options, mode)
      const tmuxSession = previous?.tmux_session ?? `openclaude-${options.id}`
      const running = await tmuxSessionExists(tmuxSession)
      if (running && !options.replace) {
        if (!previous) {
          throw new Error(
            `tmux session ${tmuxSession} already exists but is not owned by OpenClaude; choose another worker name`,
          )
        }
        if (options.resume === false) {
          throw new Error(`Worker ${options.id} is already running; use --fresh with --replace`)
        }
        if (
          options.acceptDevelopmentChannelRisk &&
          previous?.phase === "starting" &&
          !previous.development_channel_consent_at &&
          (await acceptDevelopmentChannelRisk(tmuxSession))
        ) {
          previous.development_channel_consent_at = new Date().toISOString()
          await writeWorkerState(previous, options.home)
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
        // Fence the old Channel before replacement or crash recovery.
        previous.generation = crypto.randomUUID()
        previous.phase = "offline"
        previous.pending_permissions = []
        delete previous.channel_pid
        delete previous.port
        await writeWorkerState(previous, options.home)
      }
      if (running) {
        await run([executable("tmux"), "kill-session", "-t", `=${tmuxSession}`])
      }
      if (previous?.active_request_id) {
        await failActiveRequest(previous, options.home, "worker_restarted")
        await writeWorkerState(previous, options.home)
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
        },
      }
      await writeWorkerState(state, options.home)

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
            },
            alwaysLoad: true,
          },
        },
      })
      await atomicWriteJson(
        paths.settings,
        buildSettings(options.id, state.generation, options.home),
      )

      const claudeArgs = [
        executable("claude"),
        "--name",
        `openclaude:${options.id}`,
        "--mcp-config",
        paths.mcp,
        "--settings",
        paths.settings,
        "--allowedTools",
        "mcp__openclaude__reply",
      ]
      const shouldResume = options.resume !== false && Boolean(previous?.session_id)
      if (shouldResume) claudeArgs.push("--resume", state.session_id)
      else claudeArgs.push("--session-id", state.session_id)
      if (options.model) claudeArgs.push("--model", options.model)
      if (bypass) claudeArgs.push("--dangerously-skip-permissions")
      else if (options.permissionMode) claudeArgs.push("--permission-mode", options.permissionMode)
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
        ...claudeArgs,
      ]
      try {
        await run(tmuxArgs)
        if (
          options.acceptDevelopmentChannelRisk &&
          (await acceptDevelopmentChannelRisk(tmuxSession))
        ) {
          state.development_channel_consent_at = new Date().toISOString()
          await writeWorkerState(state, options.home)
        }
      } catch (error) {
        state.phase = "error"
        state.error = error instanceof Error ? error.message : String(error)
        await writeWorkerState(state, options.home)
        throw error
      }
      return { tmuxSession, launched: true, generation: state.generation }
    },
    { ...(options.home ? { home: options.home } : {}), timeoutMs: 45_000 },
  )

  const snapshot = await waitForOnline(options.id, {
    // An unattended worker may answer a trust dialog and then the channel
    // warning before the channel connects; allow margin for both.
    timeoutMs: options.acceptDevelopmentChannelRisk ? 12_000 : 250,
    ...(options.home ? { home: options.home } : {}),
  })
  if (!snapshot) throw new Error(`Worker state disappeared after launch: ${options.id}`)
  if (!prepared.generation || snapshot.generation !== prepared.generation) {
    throw new Error(`Worker ${options.id} was stopped or replaced while it was starting`)
  }
  if (!snapshot.online && !(await tmuxSessionExists(prepared.tmuxSession))) {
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
      throw new Error(`Claude exited before worker ${options.id} came online`)
    }
    throw new Error(`Worker ${options.id} was stopped or replaced while it was starting`)
  }
  return snapshot
}

export async function stopWorker(
  id: string,
  home?: string,
  expectedGeneration?: string,
): Promise<WorkerSnapshot | undefined> {
  const found = await withWorkerLock(
    id,
    async () => {
      const state = await readWorkerState(id, home)
      if (!state) return false
      if (expectedGeneration && state.generation !== expectedGeneration) return false
      // Fence the Channel before killing it so late writes cannot mutate this worker.
      state.generation = crypto.randomUUID()
      state.phase = "offline"
      state.pending_permissions = []
      delete state.channel_pid
      delete state.port
      state.last_seen_at = new Date().toISOString()
      await writeWorkerState(state, home)
      if (await tmuxSessionExists(state.tmux_session)) {
        await run([executable("tmux"), "kill-session", "-t", `=${state.tmux_session}`])
      }
      await failActiveRequest(state, home, "worker_stopped")
      await writeWorkerState(state, home)
      return true
    },
    home ? { home, timeoutMs: 45_000 } : { timeoutMs: 45_000 },
  )
  if (!found) return undefined
  return workerSnapshot(id, home)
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
 * already matches. Best-effort: returns whether the level was observed to take
 * within the poll window; callers proceed regardless.
 */
export async function setWorkerEffort(
  id: string,
  level: ClaudeEffort,
  home?: string,
): Promise<boolean> {
  const snapshot = await workerSnapshot(id, home)
  if (!snapshot?.online) return false
  if (snapshot.status?.effort?.level === level) return true
  const tmux = executable("tmux")
  if (!(await tmuxSessionExists(snapshot.tmux_session))) return false
  // Clear any partial input, type the command, submit.
  await run([tmux, "send-keys", "-t", snapshot.tmux_session, "-l", `/effort ${level}`])
  await run([tmux, "send-keys", "-t", snapshot.tmux_session, "Enter"])
  const deadline = Date.now() + 4_000
  do {
    await Bun.sleep(200)
    const latest = await readStatus(id, home)
    if (latest?.effort?.level === level) return true
  } while (Date.now() < deadline)
  return false
}

async function ompAnthropicCredentialAdvisory(): Promise<string | undefined> {
  const database = join(homedir(), ".omp", "agent", "agent.db")
  try {
    await access(database, constants.R_OK)
  } catch {
    return undefined
  }
  try {
    const { Database } = await import("bun:sqlite")
    const handle = new Database(database, { readonly: true })
    try {
      const rows = handle.query("SELECT * FROM auth_credentials").all()
      if (rows.some((row) => /anthropic/i.test(JSON.stringify(row)))) {
        return "omp stores Anthropic credentials in ~/.omp/agent/agent.db; its built-in subscription login impersonates the Claude Code client. OpenClaude never uses those credentials. Consider disabling omp's anthropic provider (settings disabledProviders: [anthropic]) so subscription traffic flows only through the real Claude Code CLI."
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
    const advisory = await ompAnthropicCredentialAdvisory()
    if (advisory) advisories.push(advisory)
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
    runtime,
    issues,
    advisories,
  }
}
