import { access, mkdir, readFile, writeFile } from "node:fs/promises"
import { startWorker, stopWorker } from "../../src/manager.js"
import { atomicWriteJson, workerPaths } from "../../src/runtime/paths.js"
import type { WorkerState } from "../../src/types.js"
import { PROTOCOL_VERSION } from "../../src/types.js"

const [home, id, tmuxMarker] = process.argv.slice(2)
if (!home || !id || !tmuxMarker) throw new Error("expected home, worker id, and tmux marker")

const paths = workerPaths(id, home)
const now = new Date().toISOString()
const generation = crypto.randomUUID()
const requestId = "malformed-request"
const state: WorkerState = {
  protocol_version: PROTOCOL_VERSION,
  generation,
  id,
  phase: "busy",
  session_id: crypto.randomUUID(),
  tmux_session: `openclaude-${id}`,
  cwd: home,
  original_cwd: home,
  worktree: { mode: "current" },
  created_at: now,
  updated_at: now,
  active_request_id: requestId,
  pending_permissions: [],
}
await mkdir(paths.requests, { recursive: true })
await Promise.all([
  atomicWriteJson(paths.state, state),
  writeFile(`${paths.requests}/${requestId}.json`, "{malformed-json"),
  writeFile(tmuxMarker, ""),
  writeFile(
    `${tmuxMarker}.env`,
    `OPENCLAUDE_WORKER_ID=${id}\nOPENCLAUDE_HOME=${home}\nOPENCLAUDE_GENERATION=${generation}\n`,
  ),
])

let firstError: string | undefined
try {
  await stopWorker(id, home, generation)
} catch (error) {
  firstError = error instanceof Error ? error.message : String(error)
}
const afterFirst = JSON.parse(await readFile(paths.state, "utf8")) as WorkerState
let markerAfterFirst = true
try {
  await access(tmuxMarker)
} catch {
  markerAfterFirst = false
}

const restarted = await startWorker({
  id,
  cwd: home,
  home,
  expectedPreviousGeneration: afterFirst.generation,
})
const afterRestart = JSON.parse(await readFile(paths.state, "utf8")) as WorkerState
afterRestart.phase = "busy"
afterRestart.active_request_id = "missing-request-after-restart"
await atomicWriteJson(paths.state, afterRestart)
await stopWorker(id, home, restarted.generation)
const afterFinalStop = JSON.parse(await readFile(paths.state, "utf8")) as WorkerState

console.log(
  JSON.stringify({
    originalGeneration: generation,
    firstError,
    markerAfterFirst,
    afterFirstPendingGeneration: afterFirst.pending_shutdown?.generation,
    afterFirstPendingError: afterFirst.pending_shutdown?.last_error,
    afterFirstActiveRequest: afterFirst.active_request_id,
    afterFirstDiagnostic: afterFirst.error,
    restartedGeneration: restarted.generation,
    afterRestartGeneration: afterRestart.generation,
    afterFinalPendingGeneration: afterFinalStop.pending_shutdown?.generation,
    afterFinalPhase: afterFinalStop.phase,
    afterFinalActiveRequest: afterFinalStop.active_request_id,
    afterFinalDiagnostic: afterFinalStop.error,
  }),
)
