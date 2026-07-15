import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import type {
  ClaudeStatus,
  HookEvent,
  PickerCursor,
  RequestRecord,
  WorkerSnapshot,
  WorkerState,
} from "../types.js"
import { withWorkerLock } from "./lock.js"
import { assertRequestId, atomicWriteJson, readJson, runtimeRoot, workerPaths } from "./paths.js"

export async function readWorkerState(id: string, home?: string): Promise<WorkerState | undefined> {
  return readJson<WorkerState>(workerPaths(id, home).state)
}

export async function writeWorkerState(state: WorkerState, home?: string): Promise<void> {
  state.updated_at = new Date().toISOString()
  await atomicWriteJson(workerPaths(state.id, home).state, state)
}

export async function writePickerCursor(
  id: string,
  generation: string,
  cursor: PickerCursor,
  expected: PickerCursor | null,
  home?: string,
): Promise<boolean> {
  return withWorkerLock(
    id,
    async () => {
      const state = await readWorkerState(id, home)
      if (!state || state.generation !== generation || state.owner?.kind !== "opencode_picker") {
        return false
      }
      const current = state.picker_cursor ?? null
      const same = (left: PickerCursor | null, right: PickerCursor | null) =>
        left === right ||
        Boolean(
          left &&
            right &&
            left.transcript_hash === right.transcript_hash &&
            left.last_request_id === right.last_request_id &&
            Boolean(left.reset_required) === Boolean(right.reset_required),
        )
      // Duplicate observers may commit the same result, but an older turn must
      // never overwrite a cursor already advanced (or reset) by another turn.
      if (same(current, cursor)) return true
      if (!same(current, expected)) return false
      state.picker_cursor = cursor
      await writeWorkerState(state, home)
      return true
    },
    home ? { home } : {},
  )
}

export async function readStatus(id: string, home?: string): Promise<ClaudeStatus | undefined> {
  return readJson<ClaudeStatus>(workerPaths(id, home).status)
}

export async function readRequest(
  workerId: string,
  requestId: string,
  home?: string,
): Promise<RequestRecord | undefined> {
  return readJson<RequestRecord>(
    join(workerPaths(workerId, home).requests, `${assertRequestId(requestId)}.json`),
  )
}

export async function writeRequest(
  workerId: string,
  request: RequestRecord,
  home?: string,
): Promise<void> {
  request.updated_at = new Date().toISOString()
  await atomicWriteJson(
    join(workerPaths(workerId, home).requests, `${assertRequestId(request.id)}.json`),
    request,
  )
}

export async function readRecentEvents(
  id: string,
  home?: string,
  limit = 30,
): Promise<HookEvent[]> {
  try {
    const text = await readFile(workerPaths(id, home).events, "utf8")
    return text
      .trim()
      .split("\n")
      .slice(-limit)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as HookEvent]
        } catch {
          return []
        }
      })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

export function processExists(pid: number | undefined): boolean {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function workerSnapshot(
  id: string,
  home?: string,
): Promise<WorkerSnapshot | undefined> {
  const state = await readWorkerState(id, home)
  if (!state) return undefined
  const [status, recent_events] = await Promise.all([
    readStatus(id, home),
    readRecentEvents(id, home),
  ])
  const heartbeatFresh = state.last_seen_at
    ? Date.now() - Date.parse(state.last_seen_at) < 10_000
    : false
  return {
    ...state,
    online: processExists(state.channel_pid) && heartbeatFresh,
    ...(status ? { status } : {}),
    recent_events,
  }
}

export async function listWorkerIds(home?: string): Promise<string[]> {
  try {
    const entries = await readdir(join(runtimeRoot(home), "workers"), { withFileTypes: true })
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

export async function listWorkerSnapshots(home?: string): Promise<WorkerSnapshot[]> {
  const snapshots = await Promise.all(
    (await listWorkerIds(home)).map((id) => workerSnapshot(id, home)),
  )
  return snapshots.filter((snapshot): snapshot is WorkerSnapshot => snapshot !== undefined)
}
