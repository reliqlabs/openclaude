import type { ClaudeStatus, WorkerSnapshot } from "../types.js"

function normalizePath(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path
}

function matchingPathScore(
  worker: WorkerSnapshot,
  directory: string,
): { exact: boolean; preferred: boolean; specificity: number } | undefined {
  const normalizedDirectory = normalizePath(directory)
  const preferredPath = normalizePath(
    worker.status?.worktree?.path ?? worker.status?.cwd ?? worker.worktree.path ?? worker.cwd,
  )
  const candidates = [
    worker.cwd,
    worker.original_cwd,
    worker.worktree.path,
    worker.status?.cwd,
    worker.status?.worktree?.path,
  ]
    .filter((value): value is string => Boolean(value))
    .map(normalizePath)

  const exact = candidates.find((candidate) => candidate === normalizedDirectory)
  if (exact) {
    return {
      exact: true,
      preferred: preferredPath === normalizedDirectory,
      specificity: exact.length,
    }
  }

  const related = candidates.filter(
    (candidate) =>
      normalizedDirectory.startsWith(`${candidate}/`) ||
      candidate.startsWith(`${normalizedDirectory}/`),
  )
  if (!related.length) return undefined
  return {
    exact: false,
    preferred: related.includes(preferredPath),
    specificity: Math.max(...related.map((candidate) => candidate.length)),
  }
}

export function selectWorkerForDirectory(
  workers: WorkerSnapshot[],
  directory: string,
  sessionId?: string,
): WorkerSnapshot | undefined {
  const ranked = workers
    .flatMap((worker) => {
      const score = matchingPathScore(worker, directory)
      if (!score) return []
      const pickerOwner = worker.owner?.kind === "opencode_picker" ? worker.owner : undefined
      if (pickerOwner && sessionId && pickerOwner.session_id !== sessionId) return []
      const ownership = pickerOwner
        ? sessionId && pickerOwner.session_id === sessionId
          ? 2
          : 0
        : 1
      const lane =
        pickerOwner && ["title", "summary", "compaction"].includes(pickerOwner.agent) ? 0 : 1
      const activity =
        worker.phase === "busy" || worker.phase === "waiting_permission" ? 2 : worker.online ? 1 : 0
      const updated = Date.parse(worker.updated_at)
      return [
        {
          worker,
          ...score,
          ownership,
          lane,
          activity,
          updated: Number.isFinite(updated) ? updated : 0,
        },
      ]
    })
    .sort(
      (left, right) =>
        right.ownership - left.ownership ||
        right.lane - left.lane ||
        Number(right.exact) - Number(left.exact) ||
        Number(right.preferred) - Number(left.preferred) ||
        right.specificity - left.specificity ||
        right.activity - left.activity ||
        right.updated - left.updated ||
        left.worker.id.localeCompare(right.worker.id),
    )

  return ranked[0]?.worker
}

/** Claude.ai subscription windows are account-wide, not worker-local. Pick the
 * newest official sample independently from the worker selected for activity. */
export function selectFreshestRateLimits(workers: WorkerSnapshot[]): ClaudeStatus | undefined {
  return workers
    .map((worker) => worker.status)
    .filter((status): status is ClaudeStatus =>
      Boolean(status?.rate_limits?.five_hour || status?.rate_limits?.seven_day),
    )
    .sort((left, right) => {
      const captured = (status: ClaudeStatus) => {
        const value = Date.parse(status.rate_limits_captured_at ?? status.captured_at)
        return Number.isFinite(value) ? value : 0
      }
      return captured(right) - captured(left)
    })[0]
}
