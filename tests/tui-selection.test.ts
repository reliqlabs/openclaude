import { describe, expect, test } from "bun:test"
import { selectWorkerForDirectory } from "../src/opencode/worker-selection.js"
import { PROTOCOL_VERSION, type WorkerSnapshot } from "../src/types.js"

function worker(
  id: string,
  cwd: string,
  options: { originalCwd?: string; statusCwd?: string; worktreePath?: string } = {},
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
    online: true,
    recent_events: [],
    ...(options.statusCwd || options.worktreePath
      ? {
          status: {
            captured_at: now,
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
})
