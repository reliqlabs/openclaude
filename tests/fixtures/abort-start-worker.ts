import { access, readFile } from "node:fs/promises"
import { startWorker, stopWorker } from "../../src/manager.js"
import { workerPaths } from "../../src/runtime/paths.js"
import type { WorkerState } from "../../src/types.js"

const [home, id, tmuxMarker] = process.argv.slice(2)
if (!home || !id || !tmuxMarker) throw new Error("expected home, worker id, and tmux marker")

const controller = new AbortController()
const starting = startWorker({
  id,
  cwd: home,
  home,
  acceptWorkspaceTrust: true,
  signal: controller.signal,
})

let launched = false
for (let attempt = 0; attempt < 100; attempt++) {
  try {
    await access(tmuxMarker)
    launched = true
    break
  } catch {
    await Bun.sleep(10)
  }
}

if (!launched) {
  let error = "startup did not settle"
  try {
    await starting
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught)
  }
  console.log(JSON.stringify({ launched, error }))
  process.exit(2)
}

const before = JSON.parse(await readFile(workerPaths(id, home).state, "utf8")) as WorkerState
const reason = new Error("cancelled launched worker")
controller.abort(reason)
let error: string | undefined
let abortReasonPreserved = false
try {
  await starting
} catch (caught) {
  error = caught instanceof Error ? caught.message : String(caught)
  abortReasonPreserved = caught === reason
}
const afterAbort = JSON.parse(await readFile(workerPaths(id, home).state, "utf8")) as WorkerState
let markerAfterAbort = true
try {
  await access(tmuxMarker)
} catch {
  markerAfterAbort = false
}

await stopWorker(id, home, before.generation)
const afterRetry = JSON.parse(await readFile(workerPaths(id, home).state, "utf8")) as WorkerState
let markerAfterRetry = true
try {
  await access(tmuxMarker)
} catch {
  markerAfterRetry = false
}

console.log(
  JSON.stringify({
    launched,
    error,
    abortReasonPreserved,
    beforeGeneration: before.generation,
    afterAbortGeneration: afterAbort.generation,
    afterAbortPhase: afterAbort.phase,
    afterAbortPendingGeneration: afterAbort.pending_shutdown?.generation,
    markerAfterAbort,
    afterRetryGeneration: afterRetry.generation,
    afterRetryPhase: afterRetry.phase,
    afterRetryPendingGeneration: afterRetry.pending_shutdown?.generation,
    markerAfterRetry,
  }),
)
