import type { WorkerSnapshot } from "../types.js"

function normalizePath(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path
}

function matchingPathScore(
  worker: WorkerSnapshot,
  directory: string,
): { exact: boolean; preferred: boolean; specificity: number } | undefined {
  const normalizedDirectory = normalizePath(directory)
  const preferredPath = normalizePath(
    worker.status?.worktree?.path ??
      worker.status?.cwd ??
      worker.worktree.path ??
      worker.cwd,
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
): WorkerSnapshot | undefined {
  const ranked = workers
    .flatMap((worker) => {
      const score = matchingPathScore(worker, directory)
      return score ? [{ worker, ...score }] : []
    })
    .sort(
      (left, right) =>
        Number(right.exact) - Number(left.exact) ||
        Number(right.preferred) - Number(left.preferred) ||
        right.specificity - left.specificity ||
        left.worker.id.localeCompare(right.worker.id),
    )

  return ranked[0]?.worker ?? (workers.length === 1 ? workers[0] : undefined)
}
