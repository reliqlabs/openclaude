import { writeFile } from "node:fs/promises"
import { setWorkerEffort } from "../../src/manager.js"
import { withWorkerLock } from "../../src/runtime/lock.js"
import { atomicWriteJson, workerPaths } from "../../src/runtime/paths.js"
import type { ClaudeStatus, WorkerState } from "../../src/types.js"
import { PROTOCOL_VERSION } from "../../src/types.js"

const [home, id, tmuxMarker, tmuxCalls] = process.argv.slice(2)
if (!home || !id || !tmuxMarker || !tmuxCalls) {
  throw new Error("expected home, worker id, tmux marker, and tmux calls")
}

const now = new Date().toISOString()
const generation = crypto.randomUUID()
const paths = workerPaths(id, home)
const state: WorkerState = {
  protocol_version: PROTOCOL_VERSION,
  generation,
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
const status: ClaudeStatus = { captured_at: now, effort: { level: "low" } }
await Promise.all([
  atomicWriteJson(paths.state, state),
  atomicWriteJson(paths.status, status),
  writeFile(tmuxMarker, ""),
  writeFile(
    `${tmuxMarker}.env`,
    `OPENCLAUDE_WORKER_ID=${id}\nOPENCLAUDE_HOME=${home}\nOPENCLAUDE_GENERATION=${generation}\n`,
  ),
])

let writerCompleted = false
const startedAt = Date.now()
const applying = setWorkerEffort(id, "high", home, generation)
const writer = (async () => {
  for (let attempt = 0; attempt < 200; attempt++) {
    const calls = await Bun.file(tmuxCalls)
      .text()
      .catch(() => "")
    if (calls.split("\n").filter((call) => call === "send-keys").length >= 2) break
    await Bun.sleep(5)
  }
  await withWorkerLock(
    id,
    async () => {
      await atomicWriteJson(paths.status, {
        ...status,
        captured_at: new Date().toISOString(),
        effort: { level: "high" },
      })
    },
    { home },
  )
  writerCompleted = true
})()

const applied = await applying
const elapsedMs = Date.now() - startedAt
const writerCompletedWhenApplied = writerCompleted
await writer
console.log(JSON.stringify({ applied, elapsedMs, writerCompletedWhenApplied }))
