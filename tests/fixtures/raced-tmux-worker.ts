import { access, readFile } from "node:fs/promises"
import { startWorker } from "../../src/manager.js"
import { workerPaths } from "../../src/runtime/paths.js"
import type { WorkerState } from "../../src/types.js"

const [home, id, tmuxMarker, tmuxCalls] = process.argv.slice(2)
if (!home || !id || !tmuxMarker || !tmuxCalls) {
  throw new Error("expected home, worker id, tmux marker, and tmux calls")
}

let error: string | undefined
try {
  await startWorker({ id, cwd: home, home })
} catch (caught) {
  error = caught instanceof Error ? caught.message : String(caught)
}

const state = JSON.parse(await readFile(workerPaths(id, home).state, "utf8")) as WorkerState
const calls = (await readFile(tmuxCalls, "utf8")).trim().split("\n").filter(Boolean)
let markerExists = true
try {
  await access(tmuxMarker)
} catch {
  markerExists = false
}

console.log(
  JSON.stringify({
    error,
    markerExists,
    persistedTmuxSession: state.tmux_session,
    phase: state.phase,
    newSessionCalls: calls.filter((call) => call === "new-session").length,
    killSessionCalls: calls.filter((call) => call === "kill-session").length,
  }),
)
