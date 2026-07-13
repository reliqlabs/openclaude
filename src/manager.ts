import { createHash } from "node:crypto"
import { access, mkdir, realpath, unlink } from "node:fs/promises"
import { basename, dirname, extname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
  PROTOCOL_VERSION,
  type StartWorkerOptions,
  type WorkerSnapshot,
  type WorkerState,
} from "./types.js"
import {
  atomicWriteJson,
  ensurePrivateDir,
  runtimeRoot,
  workerPaths,
  writePrivateText,
} from "./runtime/paths.js"
import {
  readRequest,
  readWorkerState,
  workerSnapshot,
  writeRequest,
  writeWorkerState,
} from "./runtime/state.js"
import { withWorkerLock } from "./runtime/lock.js"
import { waitForOnline } from "./client.js"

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
  const deadline = Date.now() + 6_000
  do {
    try {
      const pane = await run([tmux, "capture-pane", "-p", "-t", tmuxSession])
      if (
        pane.stdout.includes("WARNING: Loading development channels") &&
        pane.stdout.includes("Channels: server:openclaude")
      ) {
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
      throw new Error(`External worktree path exists but is not its own Git worktree: ${destination}`)
    }
    if ((await gitCommonDir(root)) !== (await gitCommonDir(destination))) {
      throw new Error(`External worktree belongs to a different Git repository: ${destination}`)
    }
    if (!(await registeredWorktrees(root)).includes(canonicalDestination)) {
      throw new Error(`External worktree is not registered with the source repository: ${destination}`)
    }
    return destination
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }

  if (options.externalWorktreePath) await mkdir(dirname(destination), { recursive: true })
  else await ensurePrivateDir(dirname(destination))
  const branch = await externalBranchName(options.id)
  await run(
    [
      executable("git"),
      "worktree",
      "add",
      "-b",
      branch,
      destination,
      options.externalBaseRef ?? "HEAD",
    ],
    root,
  )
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

function buildSettings(workerId: string): Record<string, unknown> {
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
      mismatches.push(`model ${previous.launch.model ?? "default"} -> ${options.model ?? "default"}`)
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
      if (previous) await assertResumeCompatible(previous, options, mode)
      const tmuxSession = previous?.tmux_session ?? `openclaude-${options.id}`
      const running = await tmuxSessionExists(tmuxSession)
      if (running && !options.replace) {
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
      await atomicWriteJson(paths.settings, buildSettings(options.id))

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
        claudeArgs.push("--worktree", options.worktreeName ?? options.id)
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
    timeoutMs: options.acceptDevelopmentChannelRisk ? 8_000 : 250,
    ...(options.home ? { home: options.home } : {}),
  })
  if (!snapshot) throw new Error(`Worker state disappeared after launch: ${options.id}`)
  if (!snapshot.online && !(await tmuxSessionExists(prepared.tmuxSession))) {
    const launchGeneration = prepared.generation
    if (launchGeneration && snapshot.generation === launchGeneration) {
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

export async function doctor(): Promise<Record<string, unknown>> {
  const checks: Record<string, unknown> = {}
  for (const name of ["bun", "claude", "tmux", "git"]) {
    checks[name] = Bun.which(name) ?? null
  }
  if (checks.claude) {
    try {
      checks.claude_version = (await run([String(checks.claude), "--version"])).stdout
      const auth = JSON.parse((await run([String(checks.claude), "auth", "status"])).stdout) as Record<
        string,
        unknown
      >
      checks.claude_auth = {
        loggedIn: auth.loggedIn,
        authMethod: auth.authMethod,
        subscriptionType: auth.subscriptionType,
      }
    } catch (error) {
      checks.claude_error = error instanceof Error ? error.message : String(error)
    }
  }
  return checks
}
