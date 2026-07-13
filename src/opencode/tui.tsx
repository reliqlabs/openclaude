/** @jsxImportSource @opentui/solid */
import type { TuiPlugin, TuiPluginModule } from "@opencode-ai/plugin/tui"
import { createSignal } from "solid-js"
import { listWorkerSnapshots } from "../runtime/state.js"
import type { WorkerSnapshot } from "../types.js"
import { selectWorkerForDirectory } from "./worker-selection.js"

function percent(value: number | undefined): string {
  return value === undefined ? "—" : `${Math.round(value)}%`
}

const tui: TuiPlugin = async (api, rawOptions) => {
  const home = typeof rawOptions?.home === "string" ? rawOptions.home : undefined
  const [workers, setWorkers] = createSignal<WorkerSnapshot[]>([])

  const refresh = async () => {
    try {
      setWorkers(await listWorkerSnapshots(home))
    } catch {
      // A status widget should never destabilize the host TUI.
    }
  }
  await refresh()
  const timer = setInterval(() => void refresh(), 2_000)
  api.lifecycle.onDispose(() => clearInterval(timer))

  const currentWorker = (sessionId?: string) =>
    selectWorkerForDirectory(workers(), api.state.path.directory, sessionId)

  api.slots.register({
    order: 50,
    slots: {
      session_prompt_right(ctx, props) {
        const worker = currentWorker(props.session_id)
        if (!worker) return <text fg={ctx.theme.current.textMuted}>Claude ○</text>
        const five = worker.status?.rate_limits?.five_hour?.used_percentage
        const week = worker.status?.rate_limits?.seven_day?.used_percentage
        const phase = worker.online ? worker.phase : "offline"
        const color =
          phase === "error" || phase === "offline"
            ? ctx.theme.current.error
            : phase === "busy" || phase === "waiting_permission"
              ? ctx.theme.current.warning
              : ctx.theme.current.success
        return (
          <text fg={ctx.theme.current.textMuted}>
            Claude <span style={{ fg: color }}>● {phase}</span> · 5h {percent(five)} · 7d{" "}
            {percent(week)}
          </text>
        )
      },
      sidebar_content(ctx, props) {
        const worker = currentWorker(props.session_id)
        if (!worker) return null
        const status = worker.status
        const five = status?.rate_limits?.five_hour
        const week = status?.rate_limits?.seven_day
        const cwd = status?.worktree?.path ?? status?.cwd ?? worker.cwd
        const reset = (epoch: number | undefined) =>
          epoch ? new Date(epoch * 1_000).toLocaleTimeString() : "—"
        const limitAge = status?.rate_limits_captured_at
          ? Math.max(0, Math.round((Date.now() - Date.parse(status.rate_limits_captured_at)) / 60_000))
          : undefined
        return (
          <box flexDirection="column" marginTop={1}>
            <text fg={ctx.theme.current.textMuted}>Claude worker</text>
            <text>{worker.id} · {worker.online ? worker.phase : "offline"}</text>
            <text fg={ctx.theme.current.textMuted}>5h {percent(five?.used_percentage)} used · reset {reset(five?.resets_at)}</text>
            <text fg={ctx.theme.current.textMuted}>7d {percent(week?.used_percentage)} used · reset {reset(week?.resets_at)}</text>
            {limitAge !== undefined ? (
              <text fg={ctx.theme.current.textMuted}>limit data {limitAge}m old</text>
            ) : null}
            <text fg={ctx.theme.current.textMuted}>{cwd}</text>
            {worker.pending_permissions.length ? (
              <text fg={ctx.theme.current.warning}>
                {worker.pending_permissions.length} permission request(s)
              </text>
            ) : null}
          </box>
        )
      },
    },
  })
}

const plugin: TuiPluginModule & { id: string } = { id: "openclaude", tui }
export default plugin
