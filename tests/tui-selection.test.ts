import { describe, expect, test } from "bun:test"
import {
  selectFreshestRateLimits,
  selectWorkerForDirectory,
} from "../src/opencode/worker-selection.js"
import { PROTOCOL_VERSION, type WorkerSnapshot } from "../src/types.js"

function worker(
  id: string,
  cwd: string,
  options: {
    originalCwd?: string
    statusCwd?: string
    worktreePath?: string
    pickerSession?: string
    pickerAgent?: string
    limitsCapturedAt?: string
    fiveHourUsed?: number
  } = {},
): WorkerSnapshot {
  const now = new Date().toISOString()
  return {
    protocol_version: PROTOCOL_VERSION,
    generation: `${id}-generation`,
    id,
    phase: "idle",
    session_id: `${id}-session`,
    tmux_session: `openclaude-${id}`,
    cwd,
    original_cwd: options.originalCwd ?? cwd,
    worktree: { mode: "current" },
    created_at: now,
    updated_at: now,
    pending_permissions: [],
    ...(options.pickerSession
      ? {
          owner: {
            kind: "opencode_picker" as const,
            provider_id: "openclaude",
            session_id: options.pickerSession,
            agent: options.pickerAgent ?? "build",
            model: "sonnet",
          },
        }
      : {}),
    online: true,
    recent_events: [],
    ...(options.statusCwd || options.worktreePath || options.fiveHourUsed !== undefined
      ? {
          status: {
            captured_at: now,
            ...(options.limitsCapturedAt
              ? { rate_limits_captured_at: options.limitsCapturedAt }
              : {}),
            ...(options.fiveHourUsed !== undefined
              ? {
                  rate_limits: {
                    five_hour: {
                      used_percentage: options.fiveHourUsed,
                      resets_at: 2_000_000_000,
                    },
                  },
                }
              : {}),
            ...(options.statusCwd ? { cwd: options.statusCwd } : {}),
            ...(options.worktreePath ? { worktree: { path: options.worktreePath } } : {}),
          },
        }
      : {}),
  }
}

describe("OpenCode TUI worker selection", () => {
  test("prefers an exact path over a nested worktree match", () => {
    const root = worker("zzz-root", "/repo")
    const worktree = worker("aaa-worktree", "/repo", {
      originalCwd: "/repo",
      worktreePath: "/repo/.claude/worktrees/feature",
    })

    expect(selectWorkerForDirectory([worktree, root], "/repo")?.id).toBe("zzz-root")
  })

  test("prefers the longest matching path for a directory inside a worktree", () => {
    const root = worker("root", "/repo")
    const worktree = worker("worktree", "/repo", {
      worktreePath: "/repo/.claude/worktrees/feature",
    })

    expect(
      selectWorkerForDirectory([root, worktree], "/repo/.claude/worktrees/feature/src")?.id,
    ).toBe("worktree")
  })

  test("selects the picker worker owned by the visible OpenCode session", () => {
    const toolWorker = worker("tool-worker", "/repo")
    const first = worker("picker-first", "/repo", { pickerSession: "session-a" })
    const second = worker("picker-second", "/repo", { pickerSession: "session-b" })

    expect(selectWorkerForDirectory([toolWorker, first, second], "/repo", "session-a")?.id).toBe(
      "picker-first",
    )
    expect(selectWorkerForDirectory([toolWorker, first, second], "/repo", "session-b")?.id).toBe(
      "picker-second",
    )
    expect(selectWorkerForDirectory([first, second, toolWorker], "/repo", "session-c")?.id).toBe(
      "tool-worker",
    )
  })

  test("prefers a primary lane and never displays another session's picker worker", () => {
    const title = worker("picker-title", "/repo", {
      pickerSession: "session-a",
      pickerAgent: "title",
    })
    const build = worker("picker-build", "/repo", {
      pickerSession: "session-a",
      pickerAgent: "build",
    })

    expect(selectWorkerForDirectory([title, build], "/repo", "session-a")?.id).toBe("picker-build")
    expect(selectWorkerForDirectory([title, build], "/repo", "session-b")).toBeUndefined()
  })

  test("selects account-wide limits from the freshest worker independently", () => {
    const staleVisible = worker("visible", "/repo", {
      limitsCapturedAt: "2026-07-15T10:00:00.000Z",
      fiveHourUsed: 20,
    })
    const freshOtherProject = worker("fresh", "/other", {
      limitsCapturedAt: "2026-07-15T11:00:00.000Z",
      fiveHourUsed: 67,
    })

    expect(selectWorkerForDirectory([staleVisible, freshOtherProject], "/repo")?.id).toBe("visible")
    expect(
      selectFreshestRateLimits([staleVisible, freshOtherProject])?.rate_limits?.five_hour
        ?.used_percentage,
    ).toBe(67)
  })
})
