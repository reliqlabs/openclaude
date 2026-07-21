import { access, readFile, writeFile } from "node:fs/promises"
import { startWorker, stopWorker } from "../../src/manager.js"
import { atomicWriteJson, workerPaths } from "../../src/runtime/paths.js"
import type { RequestRecord, WorkerState } from "../../src/types.js"
import { PROTOCOL_VERSION } from "../../src/types.js"

const [home, id, tmuxMarker, tmuxCalls, tmuxArgs] = process.argv.slice(2)
if (!home || !id || !tmuxMarker || !tmuxCalls || !tmuxArgs) {
  throw new Error("expected home, worker id, tmux marker, tmux calls, and tmux args")
}

const paths = workerPaths(id, home)
const now = new Date().toISOString()
const originalGeneration = crypto.randomUUID()
const request: RequestRecord = {
  protocol_version: PROTOCOL_VERSION,
  id: "in-flight-request",
  text: "long-running work",
  phase: "working",
  created_at: now,
  updated_at: now,
  replies: [],
}
const initial: WorkerState = {
  protocol_version: PROTOCOL_VERSION,
  generation: originalGeneration,
  id,
  phase: "busy",
  session_id: crypto.randomUUID(),
  tmux_session: `openclaude-${id}`,
  cwd: home,
  original_cwd: home,
  worktree: { mode: "current" },
  created_at: now,
  updated_at: now,
  active_request_id: request.id,
  pending_permissions: [],
  launch: { strict_mcp_config: true, setting_sources: [], disable_auto_memory: true },
}
await Promise.all([
  atomicWriteJson(paths.state, initial),
  atomicWriteJson(`${paths.requests}/${request.id}.json`, request),
  writeFile(tmuxMarker, ""),
  writeFile(
    `${tmuxMarker}.env`,
    `OPENCLAUDE_WORKER_ID=${id}\nOPENCLAUDE_HOME=${home}\nOPENCLAUDE_GENERATION=${originalGeneration}\n`,
  ),
])

let firstStopError: string | undefined
try {
  await stopWorker(id, home, originalGeneration)
} catch (error) {
  firstStopError = error instanceof Error ? error.message : String(error)
}
const afterStop = JSON.parse(await readFile(paths.state, "utf8")) as WorkerState
const failedRequest = JSON.parse(
  await readFile(`${paths.requests}/${request.id}.json`, "utf8"),
) as RequestRecord

const startOptions = {
  id,
  cwd: home,
  home,
  // A start must fence against the current offline generation, not the
  // retired generation recorded only for exact shutdown retries.
  expectedPreviousGeneration: afterStop.generation,
  strictMcpConfig: true,
  settingSources: [],
  disableAutoMemory: true,
}
let blockedStartError: string | undefined
try {
  await startWorker(startOptions)
} catch (error) {
  blockedStartError = error instanceof Error ? error.message : String(error)
}
const afterBlockedStart = JSON.parse(await readFile(paths.state, "utf8")) as WorkerState
const callsAfterBlockedStart = await readFile(tmuxCalls, "utf8")

const started = await startWorker(startOptions)
const afterStart = JSON.parse(await readFile(paths.state, "utf8")) as WorkerState
const launchArguments = (await readFile(tmuxArgs, "utf8")).split("\n")
const settingSourcesIndex = launchArguments.indexOf("--setting-sources")
const callsBeforeStaleStop = await readFile(tmuxCalls, "utf8")
const staleStop = await stopWorker(id, home, originalGeneration)
const callsAfterStaleStop = await readFile(tmuxCalls, "utf8")
let markerAfterStaleStop = true
try {
  await access(tmuxMarker)
} catch {
  markerAfterStaleStop = false
}

const countCalls = (text: string, command: string) =>
  text
    .trim()
    .split("\n")
    .filter((line) => line === command).length

console.log(
  JSON.stringify({
    firstStopError,
    blockedStartError,
    afterStopGeneration: afterStop.generation,
    afterStopPendingGeneration: afterStop.pending_shutdown?.generation,
    afterStopPendingError: afterStop.pending_shutdown?.last_error,
    failedRequestPhase: failedRequest.phase,
    failedRequestError: failedRequest.error,
    afterBlockedGeneration: afterBlockedStart.generation,
    afterBlockedPendingGeneration: afterBlockedStart.pending_shutdown?.generation,
    newSessionsAfterBlockedStart: countCalls(callsAfterBlockedStart, "new-session"),
    startedGeneration: started.generation,
    afterStartGeneration: afterStart.generation,
    afterStartPendingGeneration: afterStart.pending_shutdown?.generation,
    persistedSettingSources: afterStart.launch?.setting_sources,
    persistedStrictMcpConfig: afterStart.launch?.strict_mcp_config,
    persistedDisableAutoMemory: afterStart.launch?.disable_auto_memory,
    hasStrictMcpArgument: launchArguments.includes("--strict-mcp-config"),
    emptySettingSourcesArgument:
      settingSourcesIndex >= 0 && launchArguments[settingSourcesIndex + 1] === "",
    hasDisableAutoMemoryEnvironment: launchArguments.includes("CLAUDE_CODE_DISABLE_AUTO_MEMORY=1"),
    hasSafeModeArgument: launchArguments.includes("--safe-mode"),
    staleStopIgnored: staleStop === undefined,
    staleStopTmuxCallsUnchanged: callsAfterStaleStop === callsBeforeStaleStop,
    markerAfterStaleStop,
    totalNewSessions: countCalls(callsAfterStaleStop, "new-session"),
  }),
)
