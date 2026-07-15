import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { getRequest, OpenClaudeWorkerChangedError, sendMessage } from "../src/client.js"
import {
  assertExpectedPreviousGeneration,
  assertResumeCompatible,
  isSupportedClaudeVersion,
  stopWorker,
} from "../src/manager.js"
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
import { readRecentEvents } from "../src/runtime/state.js"
import { mergeClaudeStatus } from "../src/runtime/status.js"
import { PROTOCOL_VERSION, type RequestRecord, type WorkerState } from "../src/types.js"

const cleanup: string[] = []
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

describe("private runtime state", () => {
  test("enforces the Claude version needed for prompt-correlated hooks", () => {
    expect(isSupportedClaudeVersion("2.1.195 (Claude Code)")).toBe(false)
    expect(isSupportedClaudeVersion("2.1.196 (Claude Code)")).toBe(true)
    expect(isSupportedClaudeVersion("2.2.0 (Claude Code)")).toBe(true)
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

    expect(await invoke("stale-generation")).toBe("")
    expect(await readRecentEvents(state.id, home)).toHaveLength(0)
    expect(await invoke(state.generation)).toContain('"permissionDecision":"deny"')
    expect(await invoke(state.generation, "mcp__project__openclaude__reply")).toContain(
      '"permissionDecision":"deny"',
    )
    expect(await invoke(state.generation, "mcp__openclaude__reply")).toBe("")
    expect(await readRecentEvents(state.id, home)).toHaveLength(3)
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
  })
})
