import { access, readFile, writeFile } from "node:fs/promises"
import { startWorker, stopWorker } from "../../src/manager.js"
import { atomicWriteJson, workerPaths } from "../../src/runtime/paths.js"
import type { WorkerState } from "../../src/types.js"
import { PROTOCOL_VERSION } from "../../src/types.js"

const [home, id, tmuxMarker, tmuxCalls] = process.argv.slice(2)
if (!home || !id || !tmuxMarker || !tmuxCalls) {
  throw new Error("expected home, worker id, tmux marker, and tmux calls")
}

const now = new Date().toISOString()
const state: WorkerState = {
  protocol_version: PROTOCOL_VERSION,
  generation: crypto.randomUUID(),
  id,
  phase: "offline",
  session_id: crypto.randomUUID(),
  tmux_session: `openclaude-${id}`,
  cwd: home,
  original_cwd: home,
  worktree: { mode: "current" },
  created_at: now,
  updated_at: now,
  pending_permissions: [],
}
await Promise.all([atomicWriteJson(workerPaths(id, home).state, state), writeFile(tmuxMarker, "")])

const stopped = await stopWorker(id, home, state.generation)
const afterStop = JSON.parse(await readFile(workerPaths(id, home).state, "utf8")) as WorkerState
let startError: string | undefined
try {
  await startWorker({
    id,
    cwd: home,
    home,
    replace: true,
    expectedPreviousGeneration: afterStop.generation,
  })
} catch (error) {
  startError = error instanceof Error ? error.message : String(error)
}

let markerExists = true
try {
  await access(tmuxMarker)
} catch {
  markerExists = false
}
const calls = (await readFile(tmuxCalls, "utf8")).trim().split("\n").filter(Boolean)
console.log(
  JSON.stringify({
    stoppedGeneration: stopped?.generation,
    afterStopGeneration: afterStop.generation,
    afterStopPendingGeneration: afterStop.pending_shutdown?.generation,
    startError,
    markerExists,
    displayCalls: calls.filter((call) => call === "display-message").length,
    environmentCalls: calls.filter((call) => call === "show-environment").length,
    killCalls: calls.filter((call) => call === "kill-session").length,
    newCalls: calls.filter((call) => call === "new-session").length,
  }),
)
