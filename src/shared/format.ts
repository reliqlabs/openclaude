import type { RequestRecord, WorkerSnapshot } from "../types.js"

export function formatUsage(worker: WorkerSnapshot): string {
  const five = worker.status?.rate_limits?.five_hour
  const week = worker.status?.rate_limits?.seven_day
  const item = (label: string, value: typeof five) =>
    value
      ? `${label} ${Math.round(value.used_percentage)}% used, resets ${new Date(value.resets_at * 1_000).toLocaleString()}`
      : `${label} unavailable`
  return `${item("5h", five)}; ${item("7d", week)}`
}

export function formatWorker(worker: WorkerSnapshot): string {
  const currentCwd = worker.status?.worktree?.path ?? worker.status?.cwd ?? worker.cwd
  const activity = worker.recent_events
    .filter((event) => event.tool_name)
    .slice(-5)
    .map((event) => `${event.hook_event_name}: ${event.tool_name}`)
  return [
    `${worker.id}: ${worker.online ? worker.phase : "offline"}`,
    `cwd: ${currentCwd}`,
    `tmux: ${worker.tmux_session}`,
    `usage: ${formatUsage(worker)}`,
    worker.active_request_id ? `active request: ${worker.active_request_id}` : undefined,
    worker.pending_permissions.length
      ? `permissions: ${worker.pending_permissions.map((item) => `${item.request_id} ${item.tool_name}`).join(", ")}`
      : undefined,
    activity.length
      ? `recent tools:\n${activity.map((line) => `- ${line}`).join("\n")}`
      : undefined,
    worker.error ? `error: ${worker.error}` : undefined,
  ]
    .filter(Boolean)
    .join("\n")
}

export function formatRequest(record: RequestRecord): string {
  const messages = record.replies.map((reply) => {
    const heading = reply.kind === "final" ? "Claude" : `Claude ${reply.kind}`
    return `${heading}:\n${reply.text}`
  })
  if (!messages.length) messages.push(`Claude request ${record.id} is ${record.phase}.`)
  if (!["tool_call", "completed", "needs_input", "failed"].includes(record.phase)) {
    messages.push(`Request id: ${record.id} (use claude_wait to continue waiting)`)
  }
  return messages.join("\n\n")
}
