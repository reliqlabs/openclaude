import { access, writeFile } from "node:fs/promises"
import { startWorker } from "../../src/manager.js"
import { atomicWriteJson, workerPaths } from "../../src/runtime/paths.js"
import { PROTOCOL_VERSION, type WorkerState } from "../../src/types.js"

const [home, id, tmuxMarker, replacementKeys] = process.argv.slice(2)
if (!home || !id || !tmuxMarker || !replacementKeys) {
  throw new Error("expected home, worker id, tmux marker, and replacement-key marker")
}

const now = new Date().toISOString()
const generation = crypto.randomUUID()
const state: WorkerState = {
  protocol_version: PROTOCOL_VERSION,
  generation,
  id,
  phase: "starting",
  session_id: crypto.randomUUID(),
  tmux_session: `openclaude-${id}`,
  cwd: home,
  original_cwd: home,
  worktree: { mode: "current" },
  created_at: now,
  updated_at: now,
  channel_pid: process.pid,
  last_seen_at: now,
  port: 1,
  pending_permissions: [],
}
await Promise.all([
  atomicWriteJson(workerPaths(id, home).state, state),
  writeFile(tmuxMarker, ""),
  writeFile(
    `${tmuxMarker}.env`,
    `OPENCLAUDE_WORKER_ID=${id}\nOPENCLAUDE_HOME=${home}\nOPENCLAUDE_GENERATION=${generation}\n`,
  ),
])

await startWorker({ id, cwd: home, home, acceptWorkspaceTrust: true })
let replacementReceivedKeys = true
try {
  await access(replacementKeys)
} catch {
  replacementReceivedKeys = false
}
console.log(JSON.stringify({ replacementReceivedKeys }))
