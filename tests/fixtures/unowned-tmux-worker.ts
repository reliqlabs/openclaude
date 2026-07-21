import { access, readFile, writeFile } from "node:fs/promises"
import { startWorker } from "../../src/manager.js"
import { workerPaths } from "../../src/runtime/paths.js"

const [home, id, tmuxMarker, tmuxCalls] = process.argv.slice(2)
if (!home || !id || !tmuxMarker || !tmuxCalls) {
  throw new Error("expected home, worker id, tmux marker, and tmux calls")
}

// A same-name tmux session without OpenClaude state belongs to somebody else.
// Even an explicit replacement request must not adopt or kill it.
await writeFile(tmuxMarker, "")
let error: string | undefined
try {
  await startWorker({ id, cwd: home, home, replace: true })
} catch (caught) {
  error = caught instanceof Error ? caught.message : String(caught)
}

const calls = (await readFile(tmuxCalls, "utf8")).trim().split("\n").filter(Boolean)
let markerExists = true
try {
  await access(tmuxMarker)
} catch {
  markerExists = false
}
let stateExists = true
try {
  await access(workerPaths(id, home).state)
} catch {
  stateExists = false
}

console.log(
  JSON.stringify({
    error,
    markerExists,
    stateExists,
    hasSessionCalls: calls.filter((call) => call === "has-session").length,
    newSessionCalls: calls.filter((call) => call === "new-session").length,
    killSessionCalls: calls.filter((call) => call === "kill-session").length,
  }),
)
