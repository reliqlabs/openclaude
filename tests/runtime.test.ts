import { afterEach, describe, expect, test } from "bun:test"
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  getRequest,
  OpenClaudeWorkerChangedError,
  sendMessage,
  waitForRequest,
} from "../src/client.js"
import {
  assertExpectedPreviousGeneration,
  assertResumeCompatible,
  claudeToolsArguments,
  exactTmuxSessionId,
  isSupportedClaudeVersion,
  isSupportedOmpVersion,
  isSupportedOpenCodeVersion,
  normalizeClaudeTools,
  ompAgentDatabasePath,
  ompAgentDirectory,
  setWorkerEffort,
  startupPromptAction,
  startWorker,
  stopWorker,
} from "../src/manager.js"
import { canonicalToolCallEntry } from "../src/omp/tool-protocol.js"
import {
  type AdmittedTurn,
  createCompletionPool,
  defaultPickerRuntime,
  digest,
  finalText,
  type PickerCoreOptions,
  PickerError,
  type PickerRuntime,
} from "../src/picker/core.js"
import { appendHookEvent, eventFromHook } from "../src/runtime/events.js"
import { withWorkerLock } from "../src/runtime/lock.js"
import {
  assertGitRef,
  assertRequestId,
  assertWorktreeName,
  atomicWriteJson,
  readJson,
  workerPaths,
} from "../src/runtime/paths.js"
import { reconcileActiveRequestFromHooks } from "../src/runtime/reconcile.js"
import { readRecentEvents, readWorkerState } from "../src/runtime/state.js"
import { mergeClaudeStatus } from "../src/runtime/status.js"
import { PROTOCOL_VERSION, type RequestRecord, type WorkerState } from "../src/types.js"

const cleanup: string[] = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function writeFakeLifecycleBinaries(home: string, killFailures: number) {
  const bin = join(home, "bin")
  const tmuxMarker = join(home, "fake-tmux-session")
  const tmuxCalls = join(home, "fake-tmux-calls")
  const tmuxArgs = join(home, "fake-tmux-args")
  const tmuxReplacementKeys = join(home, "fake-tmux-replacement-keys")
  const tmuxKillFailures = join(home, "fake-tmux-kill-failures")
  await mkdir(bin)
  await writeFile(
    join(bin, "claude"),
    '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "99.0.0 (Claude Code)"; fi\n',
  )
  await writeFile(tmuxKillFailures, `${killFailures}\n`)
  await writeFile(
    join(bin, "tmux"),
    [
      "#!/bin/sh",
      'printf "%s\\n" "$1" >> "$OPENCLAUDE_TEST_TMUX_CALLS"',
      'target=""',
      'next_is_target="0"',
      'for arg in "$@"; do',
      '  if [ "$next_is_target" = "1" ]; then target="$arg"; next_is_target="0";',
      '  elif [ "$arg" = "-t" ]; then next_is_target="1"; fi',
      "done",
      'case "$1" in',
      "  has-session)",
      '    if [ -f "$OPENCLAUDE_TEST_TMUX_STATE" ] &&',
      '       [ -n "$OPENCLAUDE_TEST_TMUX_DELAY_POST_LAUNCH_HAS_SESSION" ] &&',
      '       [ ! -f "$OPENCLAUDE_TEST_TMUX_STATE.has-session-delayed" ]; then',
      '      : > "$OPENCLAUDE_TEST_TMUX_STATE.has-session-delayed"',
      '      sleep "$OPENCLAUDE_TEST_TMUX_DELAY_POST_LAUNCH_HAS_SESSION"',
      "    fi",
      '    if [ -f "$OPENCLAUDE_TEST_TMUX_STATE" ]; then exit 0; fi',
      '    printf "can\'t find session: openclaude-test\\n" >&2',
      "    exit 1",
      "    ;;",
      "  new-session)",
      '    for arg in "$@"; do printf "%s\\n" "$arg"; done > "$OPENCLAUDE_TEST_TMUX_ARGS"',
      '    if [ "$OPENCLAUDE_TEST_TMUX_DUPLICATE_ON_NEW" = "1" ]; then',
      '      : > "$OPENCLAUDE_TEST_TMUX_STATE"',
      '      if [ -n "$OPENCLAUDE_TEST_TMUX_DUPLICATE_DELAY" ]; then',
      '        sleep "$OPENCLAUDE_TEST_TMUX_DUPLICATE_DELAY"',
      "      fi",
      '      printf "duplicate session: openclaude-test\\n" >&2',
      "      exit 1",
      "    fi",
      '    : > "$OPENCLAUDE_TEST_TMUX_STATE"',
      '    : > "$OPENCLAUDE_TEST_TMUX_STATE.env"',
      '    for arg in "$@"; do',
      '      case "$arg" in',
      "        OPENCLAUDE_WORKER_ID=*|OPENCLAUDE_HOME=*|OPENCLAUDE_GENERATION=*)",
      '          printf "%s\\n" "$arg" >> "$OPENCLAUDE_TEST_TMUX_STATE.env"',
      "          ;;",
      "      esac",
      "    done",
      "    ;;",
      "  display-message)",
      '    if [ -f "$OPENCLAUDE_TEST_TMUX_STATE" ]; then',
      '      if [ -f "$OPENCLAUDE_TEST_TMUX_STATE.replacement" ]; then',
      "        printf '$replacement-session\\n'",
      "      else",
      "        printf '$fake-session\\n'",
      "      fi",
      "      exit 0",
      "    fi",
      '    printf "can\'t find session: openclaude-test\\n" >&2',
      "    exit 1",
      "    ;;",
      "  show-environment)",
      '    if [ "$OPENCLAUDE_TEST_TMUX_REUSE_DURING_PROMPT" = "1" ] &&',
      '       [ -f "$OPENCLAUDE_TEST_TMUX_STATE.replacement" ] &&',
      "       [ \"$target\" = '$fake-session' ]; then",
      '      printf "can\'t find session: $target\\n" >&2',
      "      exit 1",
      "    fi",
      '    if [ ! -f "$OPENCLAUDE_TEST_TMUX_STATE" ]; then',
      '      printf "can\'t find session: openclaude-test\\n" >&2',
      "      exit 1",
      "    fi",
      '    if [ -f "$OPENCLAUDE_TEST_TMUX_STATE.env" ]; then cat "$OPENCLAUDE_TEST_TMUX_STATE.env"; fi',
      "    ;;",
      "  capture-pane)",
      '    if [ "$OPENCLAUDE_TEST_TMUX_REUSE_DURING_PROMPT" = "1" ]; then',
      '      if [ ! -f "$OPENCLAUDE_TEST_TMUX_STATE.replacement" ]; then',
      '        printf "Is this a project you created or one you trust?\\nYes, I trust this folder\\n"',
      '        : > "$OPENCLAUDE_TEST_TMUX_STATE.replacement"',
      "        exit 0",
      "      fi",
      "      if [ \"$target\" = '$fake-session' ]; then",
      '        printf "can\'t find session: $target\\n" >&2',
      "        exit 1",
      "      fi",
      '      printf "Is this a project you created or one you trust?\\nYes, I trust this folder\\n"',
      "      exit 0",
      "    fi",
      '    printf ""',
      "    ;;",
      "  send-keys)",
      '    if [ "$OPENCLAUDE_TEST_TMUX_REUSE_DURING_PROMPT" = "1" ] &&',
      '       [ -f "$OPENCLAUDE_TEST_TMUX_STATE.replacement" ] &&',
      "       [ \"$target\" != '$fake-session' ]; then",
      '      : > "$OPENCLAUDE_TEST_TMUX_REPLACEMENT_KEYS"',
      "    fi",
      "    exit 0",
      "    ;;",
      "  kill-session)",
      '    if [ ! -f "$OPENCLAUDE_TEST_TMUX_STATE" ]; then',
      '      printf "can\'t find session: openclaude-test\\n" >&2',
      "      exit 1",
      "    fi",
      '    remaining=$(cat "$OPENCLAUDE_TEST_TMUX_KILL_FAILURES")',
      '    if [ "$remaining" -gt 0 ]; then',
      '      printf "%s\\n" "$((remaining - 1))" > "$OPENCLAUDE_TEST_TMUX_KILL_FAILURES"',
      '      printf "transient tmux control failure\\n" >&2',
      "      exit 42",
      "    fi",
      '    rm -f "$OPENCLAUDE_TEST_TMUX_STATE" "$OPENCLAUDE_TEST_TMUX_STATE.env"',
      "    ;;",
      "  *) exit 1 ;;",
      "esac",
      "",
    ].join("\n"),
  )
  await Promise.all([chmod(join(bin, "claude"), 0o755), chmod(join(bin, "tmux"), 0o755)])
  return { bin, tmuxMarker, tmuxCalls, tmuxArgs, tmuxKillFailures, tmuxReplacementKeys }
}

describe("private runtime state", () => {
  test("completes and cursor-commits a durable host tool call", async () => {
    const now = new Date().toISOString()
    const generation = "tool-call-generation"
    const workerId = "tool-call-picker"
    const requestId = "tool-call-request"
    const transcript = "User: Find the matching files."
    const toolCall = {
      id: "oc-67caa49e-e272-423c-b78d-33bd4cfb99ec",
      name: "glob",
      arguments: { pattern: "**/*.ts" },
    }
    const marker = canonicalToolCallEntry(toolCall)
    const pending: RequestRecord = {
      protocol_version: PROTOCOL_VERSION,
      id: requestId,
      text: "Find the matching files.",
      phase: "working",
      created_at: now,
      updated_at: now,
      replies: [],
      host_tools: [{ name: "glob", input_schema: { type: "object" } }],
      host_tool_choice: "auto",
    }
    const completed: RequestRecord = {
      ...pending,
      phase: "tool_call",
      replies: [
        {
          kind: "tool",
          text: marker,
          created_at: now,
          tool_call: toolCall,
        },
      ],
    }
    let committed: WorkerState["picker_cursor"]
    let waits = 0
    const runtime: PickerRuntime = {
      ...defaultPickerRuntime,
      async waitForRequest() {
        waits++
        return completed
      },
      async writePickerCursor(_id, _generation, cursor) {
        committed = cursor
        return true
      },
      async workerSnapshot(id) {
        if (id !== workerId) return undefined
        return {
          protocol_version: PROTOCOL_VERSION,
          generation,
          id: workerId,
          phase: "idle",
          session_id: "tool-call-session",
          tmux_session: workerId,
          cwd: "/tmp",
          original_cwd: "/tmp",
          worktree: { mode: "current" },
          created_at: now,
          updated_at: now,
          pending_permissions: [],
          online: true,
          recent_events: [],
        }
      },
    }
    const options: PickerCoreOptions = {
      directory: "/tmp",
      worktreeMode: "current",
      permissionMode: "manual",
      acceptDevelopmentChannelRisk: true,
      waitSeconds: 1,
    }
    const turn: AdmittedTurn = {
      workerId,
      requestId,
      model: "sonnet",
      record: pending,
      generation,
      transcript,
      prefixHash: digest(transcript, 64),
      expectedCursor: null,
      cursorAction: "commit",
    }
    const pool = createCompletionPool(options, runtime)
    const lease = pool.acquire(turn)
    try {
      await expect(lease.result).resolves.toMatchObject({ record: completed, text: marker })
      expect(waits).toBe(1)
      expect(committed).toMatchObject({
        transcript_hash: digest(`${transcript}\n\nAssistant: ${marker}`, 64),
        last_request_id: requestId,
      })
    } finally {
      lease.detach()
      await pool.close()
    }
  })

  test("rejects malformed or ambiguous durable host-tool contracts as controlled errors", () => {
    const now = new Date().toISOString()
    const toolCall = {
      id: "oc-contract-check",
      name: "read",
      arguments: { path: "README.md" },
    }
    const toolReply: RequestRecord["replies"][number] = {
      kind: "tool",
      text: canonicalToolCallEntry(toolCall),
      tool_call: toolCall,
      created_at: now,
    }
    const base: RequestRecord = {
      protocol_version: PROTOCOL_VERSION,
      id: "contract-check",
      text: "Read the file",
      phase: "tool_call",
      created_at: now,
      updated_at: now,
      replies: [toolReply],
      host_tools: [{ name: "read", input_schema: { type: "object" } }],
      host_tool_choice: "auto",
    }
    const malformedChoice: RequestRecord = {
      ...base,
      host_tool_choice: {
        type: "function",
        function: null,
      } as unknown as NonNullable<RequestRecord["host_tool_choice"]>,
    }
    const mixedTerminal: RequestRecord = {
      ...base,
      replies: [{ kind: "final", text: "Conflicting final", created_at: now }, toolReply],
    }
    const mismatchedMarker: RequestRecord = {
      ...base,
      replies: [{ ...toolReply, text: "[tampered tool marker]" }],
    }

    for (const record of [malformedChoice, mixedTerminal, mismatchedMarker]) {
      try {
        finalText(record)
        throw new Error("expected finalText to reject the corrupt tool record")
      } catch (error) {
        expect(error).toBeInstanceOf(PickerError)
        expect((error as PickerError).status).toBe(502)
        expect((error as PickerError).code).toBe("invalid_tool_call")
      }
    }
  })

  test("fails a required host-tool turn when Stop fallback contains only prose", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-required-tool-fallback-"))
    cleanup.push(home)
    const now = new Date().toISOString()
    const requestId = "required-tool-request"
    const state: WorkerState = {
      protocol_version: PROTOCOL_VERSION,
      generation: "required-tool-generation",
      id: "required-tool-worker",
      phase: "busy",
      session_id: "required-tool-session",
      tmux_session: "required-tool-worker",
      cwd: home,
      original_cwd: home,
      worktree: { mode: "current" },
      created_at: now,
      updated_at: now,
      active_request_id: requestId,
      pending_permissions: [],
    }
    const record: RequestRecord = {
      protocol_version: PROTOCOL_VERSION,
      id: requestId,
      text: "You must read the manifest.",
      phase: "working",
      created_at: now,
      updated_at: now,
      replies: [],
      host_tools: [{ name: "read", input_schema: { type: "object" } }],
      host_tool_choice: { type: "tool", name: "read" },
    }
    const paths = workerPaths(state.id, home)
    await mkdir(paths.requests, { recursive: true })
    await atomicWriteJson(paths.state, state)
    await atomicWriteJson(join(paths.requests, `${requestId}.json`), record)
    await appendHookEvent(
      state.id,
      eventFromHook({
        hook_event_name: "Stop",
        session_id: state.session_id,
        prompt_id: "required-tool-prompt",
        last_assistant_message: "I chose not to call the required tool.",
      }),
      home,
    )

    expect(await reconcileActiveRequestFromHooks(state, home)).toBe(true)
    expect(await readJson<RequestRecord>(join(paths.requests, `${requestId}.json`))).toMatchObject({
      phase: "failed",
      error: "missing_required_host_tool",
      replies: [{ kind: "error", text: expect.stringContaining("required OMP tool read") }],
    })
    expect(state.active_request_id).toBeUndefined()
    expect(state.phase).toBe("error")
  })

  test("fails closed with a durable diagnostic when an active request record is missing", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-missing-active-request-"))
    cleanup.push(home)
    const now = new Date().toISOString()
    const state: WorkerState = {
      protocol_version: PROTOCOL_VERSION,
      generation: "missing-request-generation",
      id: "missing-request-worker",
      phase: "busy",
      session_id: "missing-request-session",
      tmux_session: "missing-request-worker",
      cwd: home,
      original_cwd: home,
      worktree: { mode: "current" },
      created_at: now,
      updated_at: now,
      active_request_id: "missing-request",
      pending_permissions: [
        {
          request_id: "permission-a",
          tool_name: "Bash",
          description: "must be fenced",
          input_preview: "echo unsafe",
          created_at: now,
        },
      ],
    }

    expect(await reconcileActiveRequestFromHooks(state, home)).toBe(true)
    expect(state.active_request_id).toBe("missing-request")
    expect(state.phase).toBe("finishing")
    expect(state.pending_permissions).toEqual([])
    expect(state.error).toContain("missing_active_request")
    expect(state.error).toContain("restart or stop")
  })

  test("resolves an exact tmux name from a 3.7-compatible session listing", () => {
    const sessions = [
      "$0\topenclaude-picker-sonnet-primary-abc",
      "$1\topenclaude-picker-sonnet-primary-abcdef",
      "$2\tother",
    ].join("\n")
    expect(exactTmuxSessionId(sessions, "openclaude-picker-sonnet-primary-abc")).toBe("$0")
    expect(exactTmuxSessionId(sessions, "openclaude-picker-sonnet-primary-ab")).toBeUndefined()
    expect(exactTmuxSessionId("not-an-id\tother", "other")).toBeUndefined()
  })

  test("enforces the Claude version needed for hooks and customization isolation", () => {
    expect(isSupportedClaudeVersion("2.1.210 (Claude Code)")).toBe(false)
    expect(isSupportedClaudeVersion("2.1.211 (Claude Code)")).toBe(true)
    expect(isSupportedClaudeVersion("2.2.0 (Claude Code)")).toBe(true)
  })
  test("enforces the advertised OpenCode and omp host versions", () => {
    expect(isSupportedOpenCodeVersion("opencode 1.17.17")).toBe(false)
    expect(isSupportedOpenCodeVersion("1.17.18")).toBe(true)
    expect(isSupportedOpenCodeVersion("opencode version 1.18.4")).toBe(true)
    expect(isSupportedOpenCodeVersion("opencode 2.0.0")).toBe(false)
    expect(isSupportedOmpVersion("omp/17.0.4")).toBe(false)
    expect(isSupportedOmpVersion("omp/17.0.5")).toBe(true)
    expect(isSupportedOmpVersion("oh-my-pi 17.99.0")).toBe(true)
    expect(isSupportedOmpVersion("oh-my-pi 18.0.0")).toBe(false)
  })

  test("keeps workspace trust separate from development-Channel consent", () => {
    const trust = "Is this a project you created or one you trust? Yes, I trust this folder"
    const channel = "WARNING: Loading development channels\nChannels: server:openclaude"
    expect(startupPromptAction(trust, { acceptDevelopmentChannelRisk: true })).toBeUndefined()
    expect(startupPromptAction(trust, { acceptWorkspaceTrust: true })).toBe("workspace_trust")
    expect(startupPromptAction(channel, { acceptDevelopmentChannelRisk: true })).toBe(
      "development_channel",
    )
    expect(startupPromptAction(channel, { acceptWorkspaceTrust: true })).toBeUndefined()
  })

  test("resolves omp credential storage for profiles and agent-dir overrides", () => {
    expect(ompAgentDirectory({}, "/users/tester")).toBe("/users/tester/.omp/agent")
    expect(ompAgentDirectory({ OMP_PROFILE: "review" }, "/users/tester")).toBe(
      "/users/tester/.omp/profiles/review/agent",
    )
    expect(ompAgentDirectory({ PI_CODING_AGENT_DIR: "/private/omp-agent" }, "/users/tester")).toBe(
      "/private/omp-agent",
    )
    expect(ompAgentDirectory({ PI_CODING_AGENT_DIR: "/private/omp-agent " }, "/users/tester")).toBe(
      "/private/omp-agent ",
    )
    expect(
      ompAgentDirectory(
        {
          OMP_PROFILE: "default",
          PI_PROFILE: "work",
          PI_CODING_AGENT_DIR: "/users/tester/.omp/profiles/work/agent",
        },
        "/users/tester",
      ),
    ).toBe("/users/tester/.omp/agent")
    expect(
      ompAgentDirectory(
        {
          OMP_PROFILE: "default",
          PI_PROFILE: "work",
          PI_CODING_AGENT_DIR: "/users/tester/.omp/profiles/work/agent ",
        },
        "/users/tester",
      ),
    ).toBe("/users/tester/.omp/profiles/work/agent ")
    expect(
      ompAgentDirectory(
        { OMP_PROFILE: "review", PI_CODING_AGENT_DIR: "/private/omp-agent" },
        "/users/tester",
      ),
    ).toBe("/users/tester/.omp/profiles/review/agent")
    expect(() => ompAgentDirectory({ OMP_PROFILE: "../escape" }, "/users/tester")).toThrow(
      "Invalid OMP profile",
    )
  })

  test("resolves omp's flattened XDG database paths only after migration", () => {
    const exists = (path: string) => path === "/xdg/omp" || path === "/xdg/omp/profiles/review"
    expect(
      ompAgentDatabasePath({ XDG_DATA_HOME: "/xdg" }, "/users/tester", {
        platform: "linux",
        exists,
      }),
    ).toBe("/xdg/omp/agent.db")
    expect(
      ompAgentDatabasePath({ OMP_PROFILE: "review", XDG_DATA_HOME: "/xdg" }, "/users/tester", {
        platform: "darwin",
        exists,
      }),
    ).toBe("/xdg/omp/profiles/review/agent.db")
    expect(
      ompAgentDatabasePath({ OMP_PROFILE: "other", XDG_DATA_HOME: "/xdg" }, "/users/tester", {
        platform: "linux",
        exists,
      }),
    ).toBe("/users/tester/.omp/profiles/other/agent/agent.db")
    expect(
      ompAgentDatabasePath(
        { PI_CODING_AGENT_DIR: "/private/omp-agent", XDG_DATA_HOME: "/xdg" },
        "/users/tester",
        { platform: "linux", exists },
      ),
    ).toBe("/private/omp-agent/agent.db")
    expect(
      ompAgentDatabasePath({ XDG_DATA_HOME: "/xdg" }, "/users/tester", {
        platform: "win32",
        exists,
      }),
    ).toBe("/users/tester/.omp/agent/agent.db")
    expect(
      ompAgentDatabasePath({}, "/users/tester", { platform: "linux", exists: () => true }),
    ).toBe("/users/tester/.omp/agent/agent.db")
  })

  test("normalizes Claude tool restrictions while preserving an explicit empty set", () => {
    expect(normalizeClaudeTools(undefined)).toBeUndefined()
    expect(normalizeClaudeTools([])).toEqual([])
    expect(normalizeClaudeTools(["Grep", "Read", "Grep"])).toEqual(["Grep", "Read"])
    expect(() => normalizeClaudeTools(["Read,Write"])).toThrow("cannot contain commas")
    expect(claudeToolsArguments(undefined)).toEqual([])
    expect(claudeToolsArguments([])).toEqual(["--tools", ""])
    expect(claudeToolsArguments(["Read", "Glob"])).toEqual(["--tools", "Glob,Read"])
  })

  test("requires OMP capture workers to disable Claude native tools explicitly", async () => {
    const base = {
      id: "unsafe-omp-capture",
      cwd: "/tmp",
      worktreeMode: "current" as const,
      permissionMode: "manual" as const,
      owner: {
        kind: "omp_picker" as const,
        provider_id: "openclaude",
        session_id: "unsafe-session",
        agent: "primary",
        model: "sonnet",
      },
    }
    await expect(startWorker({ ...base, tools: ["Read"] })).rejects.toThrow(
      "must explicitly disable every Claude native tool",
    )
    await expect(startWorker(base)).rejects.toThrow(
      "must explicitly disable every Claude native tool",
    )
  })

  test("does not inject effort into a replacement worker generation", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-effort-fence-test-"))
    cleanup.push(home)
    const id = "effort-fence"
    const now = new Date().toISOString()
    const state: WorkerState = {
      protocol_version: PROTOCOL_VERSION,
      generation: "replacement-generation",
      id,
      phase: "idle",
      session_id: crypto.randomUUID(),
      tmux_session: `openclaude-${id}`,
      cwd: home,
      original_cwd: home,
      worktree: { mode: "current" },
      created_at: now,
      updated_at: now,
      last_seen_at: now,
      channel_pid: process.pid,
      pending_permissions: [],
    }
    await atomicWriteJson(workerPaths(id, home).state, state)
    await expect(setWorkerEffort(id, "high", home, "retired-generation")).resolves.toBe(false)
  })

  test("observes effort status written through the same lifecycle lock", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-effort-status-test-"))
    cleanup.push(home)
    const { bin, tmuxMarker, tmuxCalls, tmuxArgs, tmuxKillFailures } =
      await writeFakeLifecycleBinaries(home, 0)
    const id = `effort-status-${crypto.randomUUID().slice(0, 8)}`
    const child = Bun.spawn(
      [
        Bun.which("bun") ?? "bun",
        join(import.meta.dir, "fixtures", "effort-status-worker.ts"),
        home,
        id,
        tmuxMarker,
        tmuxCalls,
      ],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          OPENCLAUDE_TEST_TMUX_STATE: tmuxMarker,
          OPENCLAUDE_TEST_TMUX_CALLS: tmuxCalls,
          OPENCLAUDE_TEST_TMUX_ARGS: tmuxArgs,
          OPENCLAUDE_TEST_TMUX_KILL_FAILURES: tmuxKillFailures,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (exitCode !== 0) {
      throw new Error(`effort-status fixture exited ${exitCode}: ${stderr.trim() || stdout.trim()}`)
    }
    const result = JSON.parse(stdout) as {
      applied: boolean
      elapsedMs: number
      writerCompletedWhenApplied: boolean
    }
    expect(result).toMatchObject({ applied: true, writerCompletedWhenApplied: true })
    expect(result.elapsedMs).toBeLessThan(2_000)
  })

  test("writes and replaces JSON atomically", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-test-"))
    cleanup.push(home)
    const path = join(home, "nested", "value.json")
    await atomicWriteJson(path, { value: 1 })
    await atomicWriteJson(path, { value: 2 })
    expect(await readJson<{ value: number }>(path)).toEqual({ value: 2 })
    expect((await readFile(path, "utf8")).endsWith("\n")).toBe(true)
  })

  test("rejects request ids that could escape the private request directory", () => {
    expect(() => assertRequestId("../../outside")).toThrow()
    expect(assertRequestId("req_01-safe.value")).toBe("req_01-safe.value")
  })

  test("rejects worktree names and Git refs that could become CLI flags", () => {
    expect(assertWorktreeName("feature-safe_1.2")).toBe("feature-safe_1.2")
    expect(() => assertWorktreeName("--dangerously-skip-permissions")).toThrow()
    expect(() => assertWorktreeName("../escape")).toThrow()
    expect(assertGitRef("HEAD~2")).toBe("HEAD~2")
    expect(() => assertGitRef("--help")).toThrow()
  })

  test("redacts secrets and bounds tool input previews", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-test-"))
    cleanup.push(home)
    const event = eventFromHook(
      {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: {
          command: "echo ok",
          api_key: "do-not-store",
          nested: { Authorization: "Bearer private" },
          long: "x".repeat(2_000),
        },
      },
      { includeToolInput: true },
    )
    await appendHookEvent("worker", event, home)
    const [stored] = await readRecentEvents("worker", home)
    expect(stored?.tool_input_preview).toMatchObject({
      command: "echo ok",
      api_key: "[redacted]",
      nested: { Authorization: "[redacted]" },
    })
    expect(JSON.stringify(stored).includes("do-not-store")).toBe(false)
    expect(workerPaths("worker", home).events.startsWith(home)).toBe(true)
    expect(
      eventFromHook({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "echo secret" },
      }).tool_input_preview,
    ).toBeUndefined()
  })

  test("preserves the last official rate limit sample across a resumed idle session", () => {
    const first = mergeClaudeStatus(
      undefined,
      {
        session_id: "session-a",
        model: { id: "claude" },
        rate_limits: {
          five_hour: { used_percentage: 101, resets_at: 2_000_000_000 },
          seven_day: { used_percentage: 42, resets_at: 2_100_000_000 },
        },
      },
      "2026-01-01T00:00:00.000Z",
    )
    const resumed = mergeClaudeStatus(
      first,
      { session_id: "session-a", model: { id: "claude" } },
      "2026-01-01T00:05:00.000Z",
    )
    expect(resumed.rate_limits).toEqual(first.rate_limits)
    expect(resumed.rate_limits_captured_at).toBe("2026-01-01T00:00:00.000Z")
    expect(resumed.captured_at).toBe("2026-01-01T00:05:00.000Z")
    const fresh = mergeClaudeStatus(first, { session_id: "session-b" }, "2026-01-01T00:05:00.000Z")
    expect(fresh.rate_limits).toBeUndefined()
  })

  test("fences stale hooks and blocks tools after a terminal reply", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-hook-fence-"))
    cleanup.push(home)
    const now = new Date().toISOString()
    const state: WorkerState = {
      protocol_version: PROTOCOL_VERSION,
      generation: "current-generation",
      id: "hook-fence",
      phase: "finishing",
      session_id: crypto.randomUUID(),
      tmux_session: "hook-fence",
      cwd: home,
      original_cwd: home,
      worktree: { mode: "current" },
      created_at: now,
      updated_at: now,
      active_request_id: "request-a",
      pending_permissions: [],
    }
    await atomicWriteJson(workerPaths(state.id, home).state, state)

    const invoke = async (generation: string, toolName = "Bash") => {
      const child = Bun.spawn(
        [Bun.which("bun") ?? "bun", join(import.meta.dir, "..", "src", "hook.ts")],
        {
          env: {
            ...process.env,
            OPENCLAUDE_HOME: home,
            OPENCLAUDE_WORKER_ID: state.id,
            OPENCLAUDE_GENERATION: generation,
          },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      child.stdin.write(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: toolName }))
      child.stdin.end()
      const [stdout, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        child.exited,
      ])
      expect(exitCode).toBe(0)
      return stdout
    }

    expect(await invoke("stale-generation")).toContain('"permissionDecision":"deny"')
    expect(await readRecentEvents(state.id, home)).toHaveLength(0)
    expect(await invoke(state.generation)).toContain('"permissionDecision":"deny"')
    expect(await invoke(state.generation, "mcp__project__openclaude__reply")).toContain(
      '"permissionDecision":"deny"',
    )
    expect(await invoke(state.generation, "mcp__openclaude__reply")).toBe("")
    expect(await readRecentEvents(state.id, home)).toHaveLength(3)

    state.phase = "busy"
    state.port = 12_345
    state.channel_pid = process.pid
    state.last_seen_at = new Date().toISOString()
    await atomicWriteJson(workerPaths(state.id, home).state, state)
    const activeRecord: RequestRecord = {
      protocol_version: PROTOCOL_VERSION,
      id: "request-a",
      text: "active work",
      phase: "working",
      created_at: now,
      updated_at: now,
      replies: [],
    }
    const activeRecordPath = join(workerPaths(state.id, home).requests, `${activeRecord.id}.json`)
    await atomicWriteJson(activeRecordPath, activeRecord)
    expect(await invoke(state.generation)).toBe("")

    activeRecord.phase = "finishing"
    activeRecord.replies.push({ kind: "final", text: "Done", created_at: now })
    await atomicWriteJson(activeRecordPath, activeRecord)
    expect(await invoke(state.generation)).toContain('"permissionDecision":"deny"')
    expect(await invoke(state.generation, "mcp__openclaude__omp_tool")).toBe("")
    expect(await invoke(state.generation, "mcp__project__openclaude__omp_tool")).toContain(
      '"permissionDecision":"deny"',
    )
    expect(await readWorkerState(state.id, home)).toMatchObject({
      phase: "finishing",
      pending_permissions: [],
    })

    state.phase = "busy"
    state.channel_pid = 999_999_999
    activeRecord.phase = "working"
    activeRecord.replies = []
    await Promise.all([
      atomicWriteJson(workerPaths(state.id, home).state, state),
      atomicWriteJson(activeRecordPath, activeRecord),
    ])
    expect(await invoke(state.generation)).toContain('"permissionDecision":"deny"')

    const missingIdentityEnv = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined &&
          entry[0] !== "OPENCLAUDE_WORKER_ID" &&
          entry[0] !== "OPENCLAUDE_GENERATION",
      ),
    )
    const missingIdentity = Bun.spawn(
      [Bun.which("bun") ?? "bun", join(import.meta.dir, "..", "src", "hook.ts")],
      {
        env: missingIdentityEnv,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    missingIdentity.stdin.write(
      JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash" }),
    )
    missingIdentity.stdin.end()
    const [missingIdentityOutput, missingIdentityExit] = await Promise.all([
      new Response(missingIdentity.stdout).text(),
      missingIdentity.exited,
    ])
    expect(missingIdentityExit).toBe(0)
    expect(missingIdentityOutput).toContain('"permissionDecision":"deny"')
  })

  test("serializes worker mutations across concurrent callers", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-lock-test-"))
    cleanup.push(home)
    const order: string[] = []
    const first = withWorkerLock(
      "locked",
      async () => {
        order.push("first:start")
        await Bun.sleep(75)
        order.push("first:end")
      },
      { home },
    )
    await Bun.sleep(10)
    const second = withWorkerLock(
      "locked",
      async () => {
        order.push("second:start")
        order.push("second:end")
      },
      { home },
    )
    await Promise.all([first, second])
    expect(order).toEqual(["first:start", "first:end", "second:start", "second:end"])
  })

  test("cancels a queued worker lock without allowing later callers to bypass its owner", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-abort-lock-test-"))
    cleanup.push(home)
    let releaseFirst!: () => void
    let enteredFirst!: () => void
    const firstEntered = new Promise<void>((resolve) => {
      enteredFirst = resolve
    })
    const first = withWorkerLock(
      "abort-lock",
      async () => {
        enteredFirst()
        await new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
      },
      { home },
    )
    await firstEntered

    const controller = new AbortController()
    const cancelled = withWorkerLock("abort-lock", async () => undefined, {
      home,
      signal: controller.signal,
    })
    controller.abort(new Error("cancelled lock wait"))
    await expect(cancelled).rejects.toThrow("cancelled lock wait")

    let thirdEntered = false
    const third = withWorkerLock(
      "abort-lock",
      async () => {
        thirdEntered = true
      },
      { home },
    )
    await Bun.sleep(30)
    expect(thirdEntered).toBe(false)
    releaseFirst()
    await Promise.all([first, third])
    expect(thirdEntered).toBe(true)
  })

  test("times out a queued worker lock without allowing a later caller to bypass its owner", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-timeout-lock-test-"))
    cleanup.push(home)
    let releaseFirst!: () => void
    let enteredFirst!: () => void
    const firstEntered = new Promise<void>((resolve) => {
      enteredFirst = resolve
    })
    const first = withWorkerLock(
      "timeout-lock",
      async () => {
        enteredFirst()
        await new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
      },
      { home, timeoutMs: 1_000 },
    )
    await firstEntered

    let timedOutTaskRan = false
    const startedAt = Date.now()
    await expect(
      withWorkerLock(
        "timeout-lock",
        async () => {
          timedOutTaskRan = true
        },
        { home, timeoutMs: 25 },
      ),
    ).rejects.toThrow("Timed out waiting for worker lock")
    expect(Date.now() - startedAt).toBeLessThan(250)
    expect(timedOutTaskRan).toBe(false)

    let thirdEntered = false
    const third = withWorkerLock(
      "timeout-lock",
      async () => {
        thirdEntered = true
      },
      { home, timeoutMs: 1_000 },
    )
    await Bun.sleep(30)
    expect(thirdEntered).toBe(false)
    releaseFirst()
    await Promise.all([first, third])
    expect(thirdEntered).toBe(true)
  })

  test("preserves abort reason and retries the exact fenced tmux generation", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-abort-start-test-"))
    cleanup.push(home)
    const { bin, tmuxMarker, tmuxCalls, tmuxArgs, tmuxKillFailures } =
      await writeFakeLifecycleBinaries(home, 1)

    const id = `abort-start-${crypto.randomUUID().slice(0, 8)}`
    const child = Bun.spawn(
      [
        Bun.which("bun") ?? "bun",
        join(import.meta.dir, "fixtures", "abort-start-worker.ts"),
        home,
        id,
        tmuxMarker,
      ],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          OPENCLAUDE_TEST_TMUX_STATE: tmuxMarker,
          OPENCLAUDE_TEST_TMUX_CALLS: tmuxCalls,
          OPENCLAUDE_TEST_TMUX_ARGS: tmuxArgs,
          OPENCLAUDE_TEST_TMUX_KILL_FAILURES: tmuxKillFailures,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (exitCode !== 0) {
      throw new Error(`abort-start fixture exited ${exitCode}: ${stderr.trim() || stdout.trim()}`)
    }
    const result = JSON.parse(stdout) as {
      launched: boolean
      error?: string
      abortReasonPreserved: boolean
      beforeGeneration: string
      afterAbortGeneration: string
      afterAbortPhase: string
      afterAbortPendingGeneration?: string
      markerAfterAbort: boolean
      afterRetryGeneration: string
      afterRetryPhase: string
      afterRetryPendingGeneration?: string
      markerAfterRetry: boolean
    }
    expect(result).toMatchObject({
      launched: true,
      error: "cancelled launched worker",
      abortReasonPreserved: true,
      afterAbortPhase: "offline",
      markerAfterAbort: false,
      afterRetryPhase: "offline",
      markerAfterRetry: false,
    })
    expect(result.afterAbortGeneration).not.toBe(result.beforeGeneration)
    expect(result.afterAbortPendingGeneration).toBeUndefined()
    expect(result.afterRetryGeneration).toBe(result.afterAbortGeneration)
    expect(result.afterRetryPendingGeneration).toBeUndefined()
  })

  test("fences a launched generation when cancellation lands during post-launch validation", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-post-launch-abort-test-"))
    cleanup.push(home)
    const { bin, tmuxMarker, tmuxCalls, tmuxArgs, tmuxKillFailures } =
      await writeFakeLifecycleBinaries(home, 0)
    const id = `post-launch-abort-${crypto.randomUUID().slice(0, 8)}`
    const child = Bun.spawn(
      [
        Bun.which("bun") ?? "bun",
        join(import.meta.dir, "fixtures", "post-launch-abort-worker.ts"),
        home,
        id,
        tmuxMarker,
        tmuxCalls,
      ],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          OPENCLAUDE_TEST_TMUX_STATE: tmuxMarker,
          OPENCLAUDE_TEST_TMUX_CALLS: tmuxCalls,
          OPENCLAUDE_TEST_TMUX_ARGS: tmuxArgs,
          OPENCLAUDE_TEST_TMUX_KILL_FAILURES: tmuxKillFailures,
          OPENCLAUDE_TEST_TMUX_DELAY_POST_LAUNCH_HAS_SESSION: "0.3",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (exitCode !== 0) {
      throw new Error(
        `post-launch abort fixture exited ${exitCode}: ${stderr.trim() || stdout.trim()}`,
      )
    }
    const result = JSON.parse(stdout) as {
      reachedValidation: boolean
      error?: string
      abortReasonPreserved: boolean
      phase: string
      pendingGeneration?: string
      markerExists: boolean
      killCalls: number
    }
    expect(result).toMatchObject({
      reachedValidation: true,
      error: "cancelled during post-launch validation",
      abortReasonPreserved: true,
      phase: "offline",
      markerExists: false,
      killCalls: 1,
    })
    expect(result.pendingGeneration).toBeUndefined()
  })

  test("never replaces or kills a same-name tmux session it does not own", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-unowned-tmux-test-"))
    cleanup.push(home)
    const { bin, tmuxMarker, tmuxCalls, tmuxArgs, tmuxKillFailures } =
      await writeFakeLifecycleBinaries(home, 0)
    const id = `unowned-tmux-${crypto.randomUUID().slice(0, 8)}`
    const child = Bun.spawn(
      [
        Bun.which("bun") ?? "bun",
        join(import.meta.dir, "fixtures", "unowned-tmux-worker.ts"),
        home,
        id,
        tmuxMarker,
        tmuxCalls,
      ],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          OPENCLAUDE_TEST_TMUX_STATE: tmuxMarker,
          OPENCLAUDE_TEST_TMUX_CALLS: tmuxCalls,
          OPENCLAUDE_TEST_TMUX_ARGS: tmuxArgs,
          OPENCLAUDE_TEST_TMUX_KILL_FAILURES: tmuxKillFailures,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (exitCode !== 0) {
      throw new Error(`unowned-tmux fixture exited ${exitCode}: ${stderr.trim() || stdout.trim()}`)
    }
    const result = JSON.parse(stdout) as {
      error?: string
      markerExists: boolean
      stateExists: boolean
      hasSessionCalls: number
      newSessionCalls: number
      killSessionCalls: number
    }
    expect(result).toMatchObject({
      markerExists: true,
      stateExists: false,
      hasSessionCalls: 1,
      newSessionCalls: 0,
      killSessionCalls: 0,
    })
    expect(result.error).toContain("not owned by OpenClaude")
  })

  test("stale worker state never authorizes killing a reused tmux name", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-stale-state-tmux-test-"))
    cleanup.push(home)
    const { bin, tmuxMarker, tmuxCalls, tmuxArgs, tmuxKillFailures } =
      await writeFakeLifecycleBinaries(home, 0)
    const id = `stale-state-${crypto.randomUUID().slice(0, 8)}`
    const child = Bun.spawn(
      [
        Bun.which("bun") ?? "bun",
        join(import.meta.dir, "fixtures", "stale-state-tmux-worker.ts"),
        home,
        id,
        tmuxMarker,
        tmuxCalls,
      ],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          OPENCLAUDE_TEST_TMUX_STATE: tmuxMarker,
          OPENCLAUDE_TEST_TMUX_CALLS: tmuxCalls,
          OPENCLAUDE_TEST_TMUX_ARGS: tmuxArgs,
          OPENCLAUDE_TEST_TMUX_KILL_FAILURES: tmuxKillFailures,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (exitCode !== 0) {
      throw new Error(`stale-state fixture exited ${exitCode}: ${stderr.trim() || stdout.trim()}`)
    }
    const result = JSON.parse(stdout) as {
      stoppedGeneration?: string
      afterStopGeneration: string
      afterStopPendingGeneration?: string
      startError?: string
      markerExists: boolean
      displayCalls: number
      environmentCalls: number
      killCalls: number
      newCalls: number
    }
    expect(result).toMatchObject({
      markerExists: true,
      displayCalls: 2,
      environmentCalls: 2,
      killCalls: 0,
      newCalls: 0,
    })
    expect(result.stoppedGeneration).toBe(result.afterStopGeneration)
    expect(result.afterStopPendingGeneration).toBeUndefined()
    expect(result.startError).toContain("not owned by OpenClaude")
  })

  test("never answers a startup prompt in a same-name replacement tmux session", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-reused-prompt-tmux-test-"))
    cleanup.push(home)
    const { bin, tmuxMarker, tmuxCalls, tmuxArgs, tmuxKillFailures, tmuxReplacementKeys } =
      await writeFakeLifecycleBinaries(home, 0)
    const id = `reused-prompt-${crypto.randomUUID().slice(0, 8)}`
    const child = Bun.spawn(
      [
        Bun.which("bun") ?? "bun",
        join(import.meta.dir, "fixtures", "reused-prompt-tmux-worker.ts"),
        home,
        id,
        tmuxMarker,
        tmuxReplacementKeys,
      ],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          OPENCLAUDE_TEST_TMUX_STATE: tmuxMarker,
          OPENCLAUDE_TEST_TMUX_CALLS: tmuxCalls,
          OPENCLAUDE_TEST_TMUX_ARGS: tmuxArgs,
          OPENCLAUDE_TEST_TMUX_KILL_FAILURES: tmuxKillFailures,
          OPENCLAUDE_TEST_TMUX_REUSE_DURING_PROMPT: "1",
          OPENCLAUDE_TEST_TMUX_REPLACEMENT_KEYS: tmuxReplacementKeys,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (exitCode !== 0) {
      throw new Error(`reused-prompt fixture exited ${exitCode}: ${stderr.trim() || stdout.trim()}`)
    }
    const result = JSON.parse(stdout) as { replacementReceivedKeys: boolean }
    const calls = (await readFile(tmuxCalls, "utf8")).trim().split("\n").filter(Boolean)
    expect(result.replacementReceivedKeys).toBe(false)
    expect(calls.filter((call) => call === "capture-pane").length).toBe(2)
    expect(calls.filter((call) => call === "send-keys")).toHaveLength(0)
  })

  test("relinquishes a tmux name lost to a concurrent session creation", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-raced-tmux-test-"))
    cleanup.push(home)
    const { bin, tmuxMarker, tmuxCalls, tmuxArgs, tmuxKillFailures } =
      await writeFakeLifecycleBinaries(home, 0)
    const id = `raced-tmux-${crypto.randomUUID().slice(0, 8)}`
    const child = Bun.spawn(
      [
        Bun.which("bun") ?? "bun",
        join(import.meta.dir, "fixtures", "raced-tmux-worker.ts"),
        home,
        id,
        tmuxMarker,
        tmuxCalls,
      ],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          OPENCLAUDE_TEST_TMUX_STATE: tmuxMarker,
          OPENCLAUDE_TEST_TMUX_CALLS: tmuxCalls,
          OPENCLAUDE_TEST_TMUX_ARGS: tmuxArgs,
          OPENCLAUDE_TEST_TMUX_KILL_FAILURES: tmuxKillFailures,
          OPENCLAUDE_TEST_TMUX_DUPLICATE_ON_NEW: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (exitCode !== 0) {
      throw new Error(`raced-tmux fixture exited ${exitCode}: ${stderr.trim() || stdout.trim()}`)
    }
    const result = JSON.parse(stdout) as {
      error?: string
      markerExists: boolean
      persistedTmuxSession: string
      phase: string
      newSessionCalls: number
      killSessionCalls: number
    }
    expect(result).toMatchObject({
      markerExists: true,
      phase: "error",
      newSessionCalls: 1,
      killSessionCalls: 0,
    })
    expect(result.error).toContain("duplicate session")
    expect(result.persistedTmuxSession).not.toBe(`openclaude-${id}`)
    expect(result.persistedTmuxSession).toStartWith(`openclaude-${id}-failed-`)
  })

  test("an aborted launch also relinquishes a concurrently claimed tmux name", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-abort-raced-tmux-test-"))
    cleanup.push(home)
    const { bin, tmuxMarker, tmuxCalls, tmuxArgs, tmuxKillFailures } =
      await writeFakeLifecycleBinaries(home, 0)
    const id = `abort-raced-tmux-${crypto.randomUUID().slice(0, 8)}`
    const child = Bun.spawn(
      [
        Bun.which("bun") ?? "bun",
        join(import.meta.dir, "fixtures", "abort-raced-tmux-worker.ts"),
        home,
        id,
        tmuxMarker,
        tmuxCalls,
      ],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          OPENCLAUDE_TEST_TMUX_STATE: tmuxMarker,
          OPENCLAUDE_TEST_TMUX_CALLS: tmuxCalls,
          OPENCLAUDE_TEST_TMUX_ARGS: tmuxArgs,
          OPENCLAUDE_TEST_TMUX_KILL_FAILURES: tmuxKillFailures,
          OPENCLAUDE_TEST_TMUX_DUPLICATE_ON_NEW: "1",
          OPENCLAUDE_TEST_TMUX_DUPLICATE_DELAY: "0.2",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (exitCode !== 0) {
      throw new Error(
        `abort-raced-tmux fixture exited ${exitCode}: ${stderr.trim() || stdout.trim()}`,
      )
    }
    const result = JSON.parse(stdout) as {
      raced: boolean
      error?: string
      abortReasonPreserved: boolean
      persistedTmuxSession: string
      phase: string
      pendingGeneration?: string
      newSessionCalls: number
      killSessionCalls: number
    }
    expect(result).toMatchObject({
      raced: true,
      error: "cancelled raced launch",
      abortReasonPreserved: true,
      phase: "offline",
      newSessionCalls: 1,
      killSessionCalls: 0,
    })
    expect(result.pendingGeneration).toBeUndefined()
    expect(result.persistedTmuxSession).not.toBe(`openclaude-${id}`)
    expect(result.persistedTmuxSession).toStartWith(`openclaude-${id}-failed-`)
  })

  test("blocks replacement until durable shutdown cleanup finishes", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-pending-shutdown-test-"))
    cleanup.push(home)
    const { bin, tmuxMarker, tmuxCalls, tmuxArgs, tmuxKillFailures } =
      await writeFakeLifecycleBinaries(home, 6)
    const id = `pending-shutdown-${crypto.randomUUID().slice(0, 8)}`
    const child = Bun.spawn(
      [
        Bun.which("bun") ?? "bun",
        join(import.meta.dir, "fixtures", "pending-shutdown-worker.ts"),
        home,
        id,
        tmuxMarker,
        tmuxCalls,
        tmuxArgs,
      ],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          OPENCLAUDE_TEST_TMUX_STATE: tmuxMarker,
          OPENCLAUDE_TEST_TMUX_CALLS: tmuxCalls,
          OPENCLAUDE_TEST_TMUX_ARGS: tmuxArgs,
          OPENCLAUDE_TEST_TMUX_KILL_FAILURES: tmuxKillFailures,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (exitCode !== 0) {
      throw new Error(
        `pending-shutdown fixture exited ${exitCode}: ${stderr.trim() || stdout.trim()}`,
      )
    }
    const result = JSON.parse(stdout) as {
      firstStopError?: string
      blockedStartError?: string
      afterStopGeneration: string
      afterStopPendingGeneration?: string
      afterStopPendingError?: string
      failedRequestPhase: string
      failedRequestError?: string
      afterBlockedGeneration: string
      afterBlockedPendingGeneration?: string
      newSessionsAfterBlockedStart: number
      startedGeneration?: string
      afterStartGeneration: string
      afterStartPendingGeneration?: string
      persistedSettingSources?: string[]
      persistedStrictMcpConfig?: boolean
      persistedDisableAutoMemory?: boolean
      hasStrictMcpArgument: boolean
      emptySettingSourcesArgument: boolean
      hasDisableAutoMemoryEnvironment: boolean
      hasSafeModeArgument: boolean
      staleStopIgnored: boolean
      staleStopTmuxCallsUnchanged: boolean
      markerAfterStaleStop: boolean
      totalNewSessions: number
    }
    expect(result.firstStopError).toContain("tmux cleanup")
    expect(result.firstStopError).toContain("transient tmux control failure")
    expect(result.blockedStartError).toContain("tmux cleanup")
    expect(result.afterStopPendingGeneration).toBeDefined()
    expect(result.afterStopPendingGeneration).not.toBe(result.afterStopGeneration)
    expect(result.afterStopPendingError).toContain("transient tmux control failure")
    expect(result.failedRequestPhase).toBe("failed")
    expect(result.failedRequestError).toBe("worker_stopped")
    expect(result.afterBlockedGeneration).toBe(result.afterStopGeneration)
    expect(result.afterBlockedPendingGeneration).toBe(result.afterStopPendingGeneration)
    expect(result.newSessionsAfterBlockedStart).toBe(0)
    expect(result.startedGeneration).toBe(result.afterStartGeneration)
    expect(result.afterStartGeneration).not.toBe(result.afterStopGeneration)
    expect(result.afterStartPendingGeneration).toBeUndefined()
    expect(result.persistedSettingSources).toEqual([])
    expect(result.persistedStrictMcpConfig).toBe(true)
    expect(result.persistedDisableAutoMemory).toBe(true)
    expect(result.hasStrictMcpArgument).toBe(true)
    expect(result.emptySettingSourcesArgument).toBe(true)
    expect(result.hasDisableAutoMemoryEnvironment).toBe(true)
    // Claude's safe mode would also disable OpenClaude's explicit hook and MCP
    // Channel, so provider lanes use the narrower verified controls above.
    expect(result.hasSafeModeArgument).toBe(false)
    expect(result.staleStopIgnored).toBe(true)
    expect(result.staleStopTmuxCallsUnchanged).toBe(true)
    expect(result.markerAfterStaleStop).toBe(true)
    expect(result.totalNewSessions).toBe(1)
  })

  test("clears malformed or missing active-request bookkeeping after containing tmux", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-malformed-shutdown-test-"))
    cleanup.push(home)
    const { bin, tmuxMarker, tmuxCalls, tmuxArgs, tmuxKillFailures } =
      await writeFakeLifecycleBinaries(home, 0)
    const id = `malformed-shutdown-${crypto.randomUUID().slice(0, 8)}`
    const child = Bun.spawn(
      [
        Bun.which("bun") ?? "bun",
        join(import.meta.dir, "fixtures", "malformed-shutdown-worker.ts"),
        home,
        id,
        tmuxMarker,
      ],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          OPENCLAUDE_TEST_TMUX_STATE: tmuxMarker,
          OPENCLAUDE_TEST_TMUX_CALLS: tmuxCalls,
          OPENCLAUDE_TEST_TMUX_ARGS: tmuxArgs,
          OPENCLAUDE_TEST_TMUX_KILL_FAILURES: tmuxKillFailures,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (exitCode !== 0) {
      throw new Error(
        `malformed-shutdown fixture exited ${exitCode}: ${stderr.trim() || stdout.trim()}`,
      )
    }
    const result = JSON.parse(stdout) as {
      originalGeneration: string
      firstError?: string
      markerAfterFirst: boolean
      afterFirstPendingGeneration?: string
      afterFirstPendingError?: string
      afterFirstActiveRequest?: string
      afterFirstDiagnostic?: string
      restartedGeneration: string
      afterRestartGeneration: string
      afterFinalPendingGeneration?: string
      afterFinalPhase: string
      afterFinalActiveRequest?: string
      afterFinalDiagnostic?: string
    }
    expect(result.firstError).toBeUndefined()
    expect(result.markerAfterFirst).toBe(false)
    expect(result.afterFirstPendingGeneration).toBeUndefined()
    expect(result.afterFirstPendingError).toBeUndefined()
    expect(result.afterFirstActiveRequest).toBeUndefined()
    expect(result.afterFirstDiagnostic).toContain("Discarded malformed active request")
    expect(result.restartedGeneration).toBe(result.afterRestartGeneration)
    expect(result.restartedGeneration).not.toBe(result.originalGeneration)
    expect(result.afterFinalPendingGeneration).toBeUndefined()
    expect(result.afterFinalPhase).toBe("offline")
    expect(result.afterFinalActiveRequest).toBeUndefined()
    expect(result.afterFinalDiagnostic).toContain("missing_active_request")
  })

  test("reconciles a durable terminal Stop before manager shutdown cleanup", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-terminal-shutdown-test-"))
    cleanup.push(home)
    const { bin, tmuxMarker, tmuxCalls, tmuxArgs, tmuxKillFailures } =
      await writeFakeLifecycleBinaries(home, 0)
    const id = `terminal-shutdown-${crypto.randomUUID().slice(0, 8)}`
    const child = Bun.spawn(
      [
        Bun.which("bun") ?? "bun",
        join(import.meta.dir, "fixtures", "terminal-shutdown-worker.ts"),
        home,
        id,
        tmuxMarker,
      ],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          OPENCLAUDE_TEST_TMUX_STATE: tmuxMarker,
          OPENCLAUDE_TEST_TMUX_CALLS: tmuxCalls,
          OPENCLAUDE_TEST_TMUX_ARGS: tmuxArgs,
          OPENCLAUDE_TEST_TMUX_KILL_FAILURES: tmuxKillFailures,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (exitCode !== 0) {
      throw new Error(
        `terminal-shutdown fixture exited ${exitCode}: ${stderr.trim() || stdout.trim()}`,
      )
    }
    expect(JSON.parse(stdout)).toMatchObject({
      phase: "offline",
      requestPhase: "completed",
      finalText: "Durably finished.",
      lastCompletedPromptId: "prompt-terminal-before-manager",
      markerExists: false,
    })
    const result = JSON.parse(stdout) as {
      activeRequestId?: string
      pendingGeneration?: string
      requestError?: string
    }
    expect(result.activeRequestId).toBeUndefined()
    expect(result.pendingGeneration).toBeUndefined()
    expect(result.requestError).toBeUndefined()
  })

  test("releases the cross-process worker lock when its owner is killed", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-process-lock-test-"))
    cleanup.push(home)
    const child = Bun.spawn(
      [Bun.which("bun") ?? "bun", join(import.meta.dir, "fixtures", "hold-worker-lock.ts"), home],
      { stdout: "pipe", stderr: "pipe" },
    )
    const reader = child.stdout.getReader()
    const firstChunk = await reader.read()
    expect(new TextDecoder().decode(firstChunk.value)).toContain("locked")

    let entered = false
    const waiting = withWorkerLock(
      "cross-process",
      async () => {
        entered = true
      },
      { home, timeoutMs: 3_000 },
    )
    await Bun.sleep(100)
    expect(entered).toBe(false)
    child.kill("SIGKILL")
    await child.exited
    await waiting
    expect(entered).toBe(true)
    reader.releaseLock()
  })

  test("does not stop a worker that has advanced to a newer generation", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-stop-fence-"))
    cleanup.push(home)
    const now = new Date().toISOString()
    const state: WorkerState = {
      protocol_version: PROTOCOL_VERSION,
      generation: "new-generation",
      id: "fenced-stop",
      phase: "idle",
      session_id: crypto.randomUUID(),
      tmux_session: "tmux-session-that-does-not-exist",
      cwd: home,
      original_cwd: home,
      worktree: { mode: "current" },
      created_at: now,
      updated_at: now,
      pending_permissions: [],
    }
    await atomicWriteJson(workerPaths(state.id, home).state, state)

    expect(await stopWorker(state.id, home, "old-generation")).toBeUndefined()
    expect(await readJson<WorkerState>(workerPaths(state.id, home).state)).toMatchObject({
      generation: "new-generation",
      phase: "idle",
    })
  })

  test("atomically fences named-worker starts against a changed prior generation", () => {
    const previous = {
      generation: "current-generation",
    } as WorkerState
    expect(() =>
      assertExpectedPreviousGeneration(previous, {
        id: "scoped-worker",
        expectedPreviousGeneration: null,
      }),
    ).toThrow("changed before this start operation acquired its lifecycle lock")
    expect(() =>
      assertExpectedPreviousGeneration(previous, {
        id: "scoped-worker",
        expectedPreviousGeneration: "stale-generation",
      }),
    ).toThrow("changed before this start operation acquired its lifecycle lock")
    expect(() =>
      assertExpectedPreviousGeneration(previous, {
        id: "scoped-worker",
        expectedPreviousGeneration: previous.generation,
      }),
    ).not.toThrow()
    expect(() =>
      assertExpectedPreviousGeneration(undefined, {
        id: "scoped-worker",
        expectedPreviousGeneration: null,
      }),
    ).not.toThrow()

    const pending = {
      generation: "shutdown-fence",
      pending_shutdown: { generation: "retired-generation" },
    } as WorkerState
    expect(() =>
      assertExpectedPreviousGeneration(pending, {
        id: "scoped-worker",
        expectedPreviousGeneration: "retired-generation",
      }),
    ).toThrow("changed before this start operation acquired its lifecycle lock")
    expect(() =>
      assertExpectedPreviousGeneration(pending, {
        id: "scoped-worker",
        expectedPreviousGeneration: "shutdown-fence",
      }),
    ).not.toThrow()
  })

  test("does not fall back to request files after a worker generation changes", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-client-fence-"))
    cleanup.push(home)
    const now = new Date().toISOString()
    const state: WorkerState = {
      protocol_version: PROTOCOL_VERSION,
      generation: "replacement-generation",
      id: "client-fence",
      phase: "offline",
      session_id: crypto.randomUUID(),
      tmux_session: "client-fence",
      cwd: home,
      original_cwd: home,
      worktree: { mode: "current" },
      created_at: now,
      updated_at: now,
      pending_permissions: [],
    }
    const record: RequestRecord = {
      protocol_version: PROTOCOL_VERSION,
      id: "request-from-replacement",
      text: "private replacement request",
      phase: "completed",
      created_at: now,
      updated_at: now,
      replies: [],
    }
    await atomicWriteJson(workerPaths(state.id, home).state, state)
    await atomicWriteJson(join(workerPaths(state.id, home).requests, `${record.id}.json`), record)

    await expect(
      getRequest(state.id, record.id, { home, expectedGeneration: "old-generation" }),
    ).rejects.toBeInstanceOf(OpenClaudeWorkerChangedError)
    await expect(
      sendMessage(state.id, "do not send", { home, expectedGeneration: "old-generation" }),
    ).rejects.toBeInstanceOf(OpenClaudeWorkerChangedError)
    expect(
      await getRequest(state.id, record.id, {
        home,
        expectedGeneration: state.generation,
      }),
    ).toEqual(record)

    const controller = new AbortController()
    const reason = new Error("cancelled local request fallback")
    controller.abort(reason)
    await expect(
      getRequest(state.id, record.id, {
        home,
        signal: controller.signal,
        expectedGeneration: state.generation,
      }),
    ).rejects.toBe(reason)
  })

  test("returns a durable tool_call record through the offline request fallback", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-client-tool-call-"))
    cleanup.push(home)
    const now = new Date().toISOString()
    const generation = "tool-call-fallback-generation"
    const state: WorkerState = {
      protocol_version: PROTOCOL_VERSION,
      generation,
      id: "client-tool-call",
      phase: "offline",
      session_id: crypto.randomUUID(),
      tmux_session: "client-tool-call",
      cwd: home,
      original_cwd: home,
      worktree: { mode: "current" },
      created_at: now,
      updated_at: now,
      pending_permissions: [],
    }
    const toolCall = {
      id: "oc-bc455411-bb91-4c43-824f-15089652962b",
      name: "read",
      arguments: { path: "README.md" },
    }
    const record: RequestRecord = {
      protocol_version: PROTOCOL_VERSION,
      id: "durable-tool-call",
      text: "Read the project overview.",
      phase: "tool_call",
      created_at: now,
      updated_at: now,
      replies: [
        {
          kind: "tool",
          text: canonicalToolCallEntry(toolCall),
          created_at: now,
          tool_call: toolCall,
        },
      ],
    }
    const paths = workerPaths(state.id, home)
    await atomicWriteJson(paths.state, state)
    await atomicWriteJson(join(paths.requests, `${record.id}.json`), record)

    await expect(
      waitForRequest(state.id, record.id, {
        home,
        expectedGeneration: generation,
        timeoutMs: 500,
        pollMs: 10,
      }),
    ).resolves.toEqual(record)
  })

  test("binds a connection token to the expected worker generation before transport", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-client-token-fence-"))
    cleanup.push(home)
    const paths = workerPaths("client-token-fence", home)
    const now = new Date().toISOString()
    let replacementRequests = 0
    const responseRecord: RequestRecord = {
      protocol_version: PROTOCOL_VERSION,
      id: "misdirected-request",
      text: "must not arrive",
      phase: "completed",
      created_at: now,
      updated_at: now,
      replies: [],
    }
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        replacementRequests++
        return Response.json(responseRecord)
      },
    })
    const initial: WorkerState = {
      protocol_version: PROTOCOL_VERSION,
      generation: "initial-generation",
      id: "client-token-fence",
      phase: "idle",
      session_id: crypto.randomUUID(),
      tmux_session: "client-token-fence",
      cwd: home,
      original_cwd: home,
      worktree: { mode: "current" },
      created_at: now,
      updated_at: now,
      port: server.port ?? 0,
      channel_pid: process.pid,
      last_seen_at: now,
      pending_permissions: [],
    }
    await atomicWriteJson(paths.state, initial)
    const fifo = Bun.spawnSync(["mkfifo", paths.token], { stdout: "pipe", stderr: "pipe" })
    if (fifo.exitCode !== 0) {
      throw new Error(new TextDecoder().decode(fifo.stderr).trim() || "mkfifo failed")
    }
    const writerReady = join(home, "token-writer-ready")
    const releaseWriter = join(home, "release-token-writer")
    const writer = Bun.spawn(
      [
        "sh",
        "-c",
        'exec 3>"$1"\n: > "$2"\nwhile [ ! -f "$3" ]; do sleep 0.01; done\nprintf "replacement-token\\n" >&3',
        "sh",
        paths.token,
        writerReady,
        releaseWriter,
      ],
      { stdout: "pipe", stderr: "pipe" },
    )
    // Omit expectedGeneration to cover standalone CLI callers as well as
    // picker callers that supply an explicit generation fence.
    const pending = sendMessage(initial.id, "sensitive turn", { home })
    try {
      let ready = false
      for (let attempt = 0; attempt < 200; attempt++) {
        try {
          await access(writerReady)
          ready = true
          break
        } catch {
          await Bun.sleep(5)
        }
      }
      if (!ready) throw new Error("client never entered the fenced token read")
      await atomicWriteJson(paths.state, {
        ...initial,
        generation: "replacement-generation",
        session_id: crypto.randomUUID(),
        updated_at: new Date().toISOString(),
      })
      await writeFile(releaseWriter, "")
      await expect(pending).rejects.toBeInstanceOf(OpenClaudeWorkerChangedError)
      const writerExit = await writer.exited
      if (writerExit !== 0) {
        throw new Error((await new Response(writer.stderr).text()).trim() || "token writer failed")
      }
      expect(replacementRequests).toBe(0)
    } finally {
      await writeFile(releaseWriter, "").catch(() => undefined)
      server.stop(true)
    }
  })

  test("cancels promptly while waiting between request polls", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-client-poll-abort-"))
    cleanup.push(home)
    const id = "client-poll-abort"
    const paths = workerPaths(id, home)
    const now = new Date().toISOString()
    let polls = 0
    const pendingRecord: RequestRecord = {
      protocol_version: PROTOCOL_VERSION,
      id: "pending-request",
      text: "long request",
      phase: "working",
      created_at: now,
      updated_at: now,
      replies: [],
    }
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        polls++
        return Response.json(pendingRecord)
      },
    })
    const state: WorkerState = {
      protocol_version: PROTOCOL_VERSION,
      generation: "poll-generation",
      id,
      phase: "busy",
      session_id: crypto.randomUUID(),
      tmux_session: id,
      cwd: home,
      original_cwd: home,
      worktree: { mode: "current" },
      created_at: now,
      updated_at: now,
      port: server.port ?? 0,
      channel_pid: process.pid,
      last_seen_at: now,
      active_request_id: pendingRecord.id,
      pending_permissions: [],
    }
    await atomicWriteJson(paths.state, state)
    await writeFile(paths.token, "poll-token\n")
    const controller = new AbortController()
    const reason = new Error("cancelled between polls")
    const waiting = waitForRequest(id, pendingRecord.id, {
      home,
      pollMs: 5_000,
      signal: controller.signal,
    })
    try {
      for (let attempt = 0; attempt < 100 && polls === 0; attempt++) await Bun.sleep(5)
      expect(polls).toBe(1)
      const abortedAt = Date.now()
      controller.abort(reason)
      await expect(waiting).rejects.toBe(reason)
      expect(Date.now() - abortedAt).toBeLessThan(250)
    } finally {
      controller.abort(reason)
      server.stop(true)
    }
  })

  test("refuses to resume a worker in a different cwd or worktree mode", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "openclaude-resume-a-"))
    const other = await mkdtemp(join(tmpdir(), "openclaude-resume-b-"))
    cleanup.push(cwd, other)
    const now = new Date().toISOString()
    const previous: WorkerState = {
      protocol_version: PROTOCOL_VERSION,
      generation: crypto.randomUUID(),
      id: "resume-test",
      phase: "offline",
      session_id: crypto.randomUUID(),
      tmux_session: "resume-test",
      cwd,
      original_cwd: cwd,
      worktree: { mode: "current" },
      created_at: now,
      updated_at: now,
      pending_permissions: [],
    }
    await expect(
      assertResumeCompatible(previous, { id: previous.id, cwd }),
    ).resolves.toBeUndefined()
    await expect(assertResumeCompatible(previous, { id: previous.id, cwd: other })).rejects.toThrow(
      "different launch context",
    )
    await expect(
      assertResumeCompatible(previous, {
        id: previous.id,
        cwd,
        worktreeMode: "claude",
      }),
    ).rejects.toThrow("worktree mode")
    await expect(
      assertResumeCompatible(previous, {
        id: previous.id,
        cwd: other,
        worktreeMode: "claude",
        resume: false,
      }),
    ).resolves.toBeUndefined()
  })

  test("refuses to reuse picker workers with a different model, permission mode, or owner", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "openclaude-picker-resume-"))
    cleanup.push(cwd)
    const now = new Date().toISOString()
    const owner = {
      kind: "opencode_picker" as const,
      provider_id: "openclaude",
      session_id: "session-a",
      agent: "build",
      model: "sonnet",
    }
    const previous: WorkerState = {
      protocol_version: PROTOCOL_VERSION,
      generation: crypto.randomUUID(),
      id: "picker-worker",
      phase: "offline",
      session_id: crypto.randomUUID(),
      tmux_session: "picker-worker",
      cwd,
      original_cwd: cwd,
      worktree: { mode: "current" },
      created_at: now,
      updated_at: now,
      pending_permissions: [],
      owner,
      launch: { model: "sonnet", permission_mode: "bypass" },
    }
    await expect(
      assertResumeCompatible(previous, {
        id: previous.id,
        cwd,
        model: "sonnet",
        permissionMode: "bypass",
        owner,
      }),
    ).resolves.toBeUndefined()
    await expect(
      assertResumeCompatible(previous, {
        id: previous.id,
        cwd,
        model: "opus",
        permissionMode: "bypass",
        owner,
      }),
    ).rejects.toThrow("model sonnet -> opus")
    await expect(
      assertResumeCompatible(previous, {
        id: previous.id,
        cwd,
        model: "sonnet",
        permissionMode: "manual",
        owner,
      }),
    ).rejects.toThrow("permission mode bypass -> manual")
    await expect(
      assertResumeCompatible(previous, {
        id: previous.id,
        cwd,
        model: "sonnet",
        permissionMode: "bypass",
      }),
    ).rejects.toThrow("worker ownership changed")

    delete previous.launch
    await expect(
      assertResumeCompatible(previous, {
        id: previous.id,
        cwd,
        model: "sonnet",
        permissionMode: "bypass",
        owner,
      }),
    ).rejects.toThrow("model default -> sonnet")
  })

  test("refuses to resume with different Claude tools or strict MCP isolation", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "openclaude-tool-resume-"))
    cleanup.push(cwd)
    const now = new Date().toISOString()
    const previous: WorkerState = {
      protocol_version: PROTOCOL_VERSION,
      generation: crypto.randomUUID(),
      id: "restricted-worker",
      phase: "offline",
      session_id: crypto.randomUUID(),
      tmux_session: "restricted-worker",
      cwd,
      original_cwd: cwd,
      worktree: { mode: "current" },
      created_at: now,
      updated_at: now,
      pending_permissions: [],
      launch: { tools: ["Read", "Grep"], strict_mcp_config: true },
    }
    await expect(
      assertResumeCompatible(previous, {
        id: previous.id,
        cwd,
        tools: ["Grep", "Read", "Read"],
        strictMcpConfig: true,
      }),
    ).resolves.toBeUndefined()
    await expect(
      assertResumeCompatible(previous, {
        id: previous.id,
        cwd,
        tools: ["Read"],
        strictMcpConfig: true,
      }),
    ).rejects.toThrow("tools Grep,Read -> Read")
    await expect(
      assertResumeCompatible(previous, {
        id: previous.id,
        cwd,
        tools: ["Read", "Grep"],
      }),
    ).rejects.toThrow("strict MCP config true -> false")

    previous.launch = { tools: [] }
    await expect(
      assertResumeCompatible(previous, { id: previous.id, cwd, tools: [] }),
    ).resolves.toBeUndefined()
    await expect(assertResumeCompatible(previous, { id: previous.id, cwd })).rejects.toThrow(
      "tools none -> default",
    )
  })

  test("refuses to resume with different setting sources or auto-memory isolation", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "openclaude-setting-resume-"))
    cleanup.push(cwd)
    const now = new Date().toISOString()
    const previous: WorkerState = {
      protocol_version: PROTOCOL_VERSION,
      generation: crypto.randomUUID(),
      id: "isolated-worker",
      phase: "offline",
      session_id: crypto.randomUUID(),
      tmux_session: "isolated-worker",
      cwd,
      original_cwd: cwd,
      worktree: { mode: "current" },
      created_at: now,
      updated_at: now,
      pending_permissions: [],
      launch: { setting_sources: ["user", "local"], disable_auto_memory: true },
    }
    await expect(
      assertResumeCompatible(previous, {
        id: previous.id,
        cwd,
        settingSources: ["local", "user", "user"],
        disableAutoMemory: true,
      }),
    ).resolves.toBeUndefined()
    await expect(
      assertResumeCompatible(previous, {
        id: previous.id,
        cwd,
        settingSources: ["project"],
        disableAutoMemory: true,
      }),
    ).rejects.toThrow("setting sources user,local -> project")
    await expect(
      assertResumeCompatible(previous, {
        id: previous.id,
        cwd,
        settingSources: ["user", "local"],
      }),
    ).rejects.toThrow("disable auto-memory true -> false")

    previous.launch = { setting_sources: [], disable_auto_memory: true }
    await expect(
      assertResumeCompatible(previous, {
        id: previous.id,
        cwd,
        settingSources: [],
        disableAutoMemory: true,
      }),
    ).resolves.toBeUndefined()
    await expect(
      assertResumeCompatible(previous, {
        id: previous.id,
        cwd,
        disableAutoMemory: true,
      }),
    ).rejects.toThrow("setting sources none -> default")
  })
})
