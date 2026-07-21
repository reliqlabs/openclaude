import { access, readFile, writeFile } from "node:fs/promises"
import { stopWorker } from "../../src/manager.js"
import { appendHookEvent, eventFromHook } from "../../src/runtime/events.js"
import { atomicWriteJson, workerPaths } from "../../src/runtime/paths.js"
import type { RequestRecord, WorkerState } from "../../src/types.js"
import { PROTOCOL_VERSION } from "../../src/types.js"

const [home, id, tmuxMarker] = process.argv.slice(2)
if (!home || !id || !tmuxMarker) throw new Error("expected home, worker id, and tmux marker")

const paths = workerPaths(id, home)
const now = new Date().toISOString()
const generation = crypto.randomUUID()
const promptId = "prompt-terminal-before-manager"
const request: RequestRecord = {
  protocol_version: PROTOCOL_VERSION,
  id: "terminal-before-manager",
  text: "finish immediately",
  phase: "finishing",
  created_at: now,
  updated_at: now,
  prompt_id: promptId,
  replies: [{ kind: "final", text: "Durably finished.", created_at: now }],
}
const state: WorkerState = {
  protocol_version: PROTOCOL_VERSION,
  generation,
  id,
  phase: "finishing",
  session_id: crypto.randomUUID(),
  tmux_session: `openclaude-${id}`,
  cwd: home,
  original_cwd: home,
  worktree: { mode: "current" },
  created_at: now,
  updated_at: now,
  active_request_id: request.id,
  pending_permissions: [],
}
await Promise.all([
  atomicWriteJson(paths.state, state),
  atomicWriteJson(`${paths.requests}/${request.id}.json`, request),
  writeFile(tmuxMarker, ""),
  writeFile(
    `${tmuxMarker}.env`,
    `OPENCLAUDE_WORKER_ID=${id}\nOPENCLAUDE_HOME=${home}\nOPENCLAUDE_GENERATION=${generation}\n`,
  ),
])
await appendHookEvent(
  id,
  eventFromHook({
    hook_event_name: "Stop",
    session_id: state.session_id,
    prompt_id: promptId,
    last_assistant_message: "Durably finished.",
  }),
  home,
)

await stopWorker(id, home, generation)
const after = JSON.parse(await readFile(paths.state, "utf8")) as WorkerState
const completed = JSON.parse(
  await readFile(`${paths.requests}/${request.id}.json`, "utf8"),
) as RequestRecord
let markerExists = true
try {
  await access(tmuxMarker)
} catch {
  markerExists = false
}

console.log(
  JSON.stringify({
    phase: after.phase,
    activeRequestId: after.active_request_id,
    pendingGeneration: after.pending_shutdown?.generation,
    lastCompletedPromptId: after.last_completed_prompt_id,
    requestPhase: completed.phase,
    requestError: completed.error,
    finalText: completed.replies.find((reply) => reply.kind === "final")?.text,
    markerExists,
  }),
)
