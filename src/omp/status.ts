import { attachCommand } from "../manager.js"
import { formatWorker } from "../shared/format.js"
import { filterProjectWorkers } from "../shared/project-workers.js"
import { defaultWorkerRuntime, type WorkerRuntime } from "../shared/worker-runtime.js"
import { selectFreshestRateLimits, selectWorkerForDirectory } from "../shared/worker-selection.js"
import type { WorkerSnapshot } from "../types.js"
import type { PiExtensionAPI, PiExtensionContext } from "./pi-types.js"

const STATUS_KEY = "openclaude"
const REFRESH_MS = 2_000

function percent(value: number | undefined): string {
  return value === undefined ? "—" : `${Math.round(value)}%`
}

export function statusLine(
  workers: WorkerSnapshot[],
  accountWorkers: WorkerSnapshot[],
  directory: string,
  sessionId?: string,
): string | undefined {
  const worker = selectWorkerForDirectory(workers, directory, sessionId)
  if (!worker) return undefined
  const limits = selectFreshestRateLimits(accountWorkers)
  const five = limits?.rate_limits?.five_hour?.used_percentage
  const week = limits?.rate_limits?.seven_day?.used_percentage
  const phase = worker.online ? worker.phase : "offline"
  const pending = worker.pending_permissions.length
    ? ` · ${worker.pending_permissions.length} permission(s)`
    : ""
  return `Claude ● ${phase} · 5h ${percent(five)} · 7d ${percent(week)}${pending}`
}

async function refresh(ctx: PiExtensionContext, runtime: WorkerRuntime): Promise<void> {
  try {
    const all = await runtime.listWorkerSnapshots()
    const project = await filterProjectWorkers(ctx.cwd, all)
    const sessionId = ctx.sessionManager.getSessionId()
    ctx.ui.setStatus(STATUS_KEY, statusLine(project, all, ctx.cwd, sessionId))
    const pending = project.flatMap((worker) =>
      worker.pending_permissions.map(
        (permission) =>
          `⚠ ${worker.id}: ${permission.tool_name} awaits claude_permission ${permission.request_id}`,
      ),
    )
    ctx.ui.setWidget(STATUS_KEY, pending.length ? pending : undefined, {
      placement: "belowEditor",
    })
  } catch {
    // A status surface must never destabilize the host session.
  }
}

export function attachStatus(
  pi: PiExtensionAPI,
  runtime: WorkerRuntime = defaultWorkerRuntime,
): void {
  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) return
    void refresh(ctx, runtime)
    ctx.setInterval(() => void refresh(ctx, runtime), REFRESH_MS)
  })
  pi.on("session_shutdown", (_event, ctx) => {
    ctx.ui.setStatus(STATUS_KEY, undefined)
    ctx.ui.setWidget(STATUS_KEY, undefined)
  })
}

export function registerClaudeCommand(
  pi: PiExtensionAPI,
  runtime: WorkerRuntime = defaultWorkerRuntime,
): void {
  pi.registerCommand("claude", {
    description: "Show OpenClaude worker status for this project (usage: /claude [worker])",
    async handler(args, ctx) {
      const all = await runtime.listWorkerSnapshots()
      const project = await filterProjectWorkers(ctx.cwd, all)
      const wanted = args.trim()
      const selected = wanted ? project.filter((worker) => worker.id === wanted) : project
      if (!selected.length) {
        ctx.ui.notify(
          wanted ? `No Claude worker ${wanted} in this project.` : "No Claude workers found.",
          "info",
        )
        return
      }
      const lines = selected.flatMap((worker) => [
        ...formatWorker(worker).split("\n"),
        `attach: ${attachCommand(worker)}`,
        "",
      ])
      ctx.ui.setWidget(`${STATUS_KEY}-report`, lines, { placement: "belowEditor" })
      ctx.setTimeout(() => ctx.ui.setWidget(`${STATUS_KEY}-report`, undefined), 30_000)
    },
  })
}
