import { access, readFile } from "node:fs/promises"
import { startWorker } from "../../src/manager.js"
import { workerPaths } from "../../src/runtime/paths.js"
import type { WorkerState } from "../../src/types.js"

const [home, id, tmuxMarker, tmuxCalls] = process.argv.slice(2)
if (!home || !id || !tmuxMarker || !tmuxCalls) {
  throw new Error("expected home, worker id, tmux marker, and tmux calls")
}

const controller = new AbortController()
const reason = new Error("cancelled raced launch")
const starting = startWorker({ id, cwd: home, home, signal: controller.signal })
let raced = false
for (let attempt = 0; attempt < 100; attempt++) {
  try {
    await access(tmuxMarker)
    raced = true
    break
  } catch {
    await Bun.sleep(10)
  }
}
if (raced) controller.abort(reason)

let error: string | undefined
let abortReasonPreserved = false
try {
  await starting
} catch (caught) {
  error = caught instanceof Error ? caught.message : String(caught)
  abortReasonPreserved = caught === reason
}

const state = JSON.parse(await readFile(workerPaths(id, home).state, "utf8")) as WorkerState
const calls = (await readFile(tmuxCalls, "utf8")).trim().split("\n").filter(Boolean)
console.log(
  JSON.stringify({
    raced,
    error,
    abortReasonPreserved,
    persistedTmuxSession: state.tmux_session,
    phase: state.phase,
    pendingGeneration: state.pending_shutdown?.generation,
    newSessionCalls: calls.filter((call) => call === "new-session").length,
    killSessionCalls: calls.filter((call) => call === "kill-session").length,
  }),
)
