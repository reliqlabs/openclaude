import { createHash } from "node:crypto"
import { basename } from "node:path"
import {
  tool,
  type Plugin,
  type PluginModule,
  type PluginOptions,
  type ToolContext,
} from "@opencode-ai/plugin"
import {
  decidePermission,
  listWorkerSnapshots,
  sendMessage,
  waitForRequest,
  workerSnapshot,
} from "../client.js"
import { attachCommand, startWorker, stopWorker } from "../manager.js"
import type { RequestRecord, WorkerSnapshot, WorktreeMode } from "../types.js"
import {
  createPickerBroker,
  pickerProviderConfig,
  type PickerBroker,
} from "./provider.js"

const z = tool.schema

interface OpenClaudeOptions {
  worker?: string
  autoStart: boolean
  permissionMode?: "manual" | "acceptEdits" | "auto" | "plan" | "bypass"
  model?: string
  worktreeMode: WorktreeMode
  waitSeconds: number
  acceptDevelopmentChannelRisk: boolean
  picker: boolean
  pickerWaitSeconds: number
}

function optionsFrom(raw?: PluginOptions): OpenClaudeOptions {
  const permissionMode =
    typeof raw?.permissionMode === "string" &&
    ["manual", "acceptEdits", "auto", "plan", "bypass"].includes(raw.permissionMode)
      ? (raw.permissionMode as OpenClaudeOptions["permissionMode"])
      : undefined
  const worktreeMode =
    raw?.worktreeMode === "external" || raw?.worktreeMode === "claude"
      ? raw.worktreeMode
      : "current"
  return {
    autoStart: raw?.autoStart !== false,
    worktreeMode,
    waitSeconds:
      typeof raw?.waitSeconds === "number" && raw.waitSeconds >= 0 ? raw.waitSeconds : 120,
    acceptDevelopmentChannelRisk: raw?.acceptDevelopmentChannelRisk === true,
    picker: raw?.picker === true,
    pickerWaitSeconds:
      typeof raw?.pickerWaitSeconds === "number" &&
      raw.pickerWaitSeconds > 0 &&
      raw.pickerWaitSeconds <= 7_200
        ? raw.pickerWaitSeconds
        : 1_800,
    ...(typeof raw?.worker === "string" ? { worker: raw.worker } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(typeof raw?.model === "string" ? { model: raw.model } : {}),
  }
}

function defaultWorker(directory: string): string {
  const slug = basename(directory)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40)
  const digest = createHash("sha256").update(directory).digest("hex").slice(0, 8)
  return `${slug || "project"}-${digest}`
}

function workerId(explicit: string | undefined, configured: string | undefined, directory: string): string {
  return explicit || configured || defaultWorker(directory)
}

function formatUsage(worker: WorkerSnapshot): string {
  const five = worker.status?.rate_limits?.five_hour
  const week = worker.status?.rate_limits?.seven_day
  const item = (label: string, value: typeof five) =>
    value
      ? `${label} ${Math.round(value.used_percentage)}% used, resets ${new Date(value.resets_at * 1_000).toLocaleString()}`
      : `${label} unavailable`
  return `${item("5h", five)}; ${item("7d", week)}`
}

function formatWorker(worker: WorkerSnapshot): string {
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
    activity.length ? `recent tools:\n${activity.map((line) => `- ${line}`).join("\n")}` : undefined,
    worker.error ? `error: ${worker.error}` : undefined,
  ]
    .filter(Boolean)
    .join("\n")
}

function formatRequest(record: RequestRecord): string {
  const messages = record.replies.map((reply) => {
    const heading = reply.kind === "final" ? "Claude" : `Claude ${reply.kind}`
    return `${heading}:\n${reply.text}`
  })
  if (!messages.length) messages.push(`Claude request ${record.id} is ${record.phase}.`)
  if (!["completed", "needs_input", "failed"].includes(record.phase)) {
    messages.push(`Request id: ${record.id} (use claude_wait to continue waiting)`)
  }
  return messages.join("\n\n")
}

async function askForLaunchRisks(
  context: ToolContext,
  worker: string,
  risks: string[],
): Promise<void> {
  if (!risks.length) return
  await context.ask({
    permission: "claude_worker_dangerous",
    patterns: risks.map((risk) => `${worker}:${risk}`),
    always: [],
    metadata: { worker, risks },
  })
}

async function relayPendingPermissions(
  worker: string,
  context: ToolContext,
  handled: Set<string>,
  decisions: Map<string, "allow" | "deny">,
): Promise<void> {
  const latest = await workerSnapshot(worker)
  for (const permission of latest?.pending_permissions ?? []) {
    if (handled.has(permission.request_id)) continue
    let behavior = decisions.get(permission.request_id)
    if (!behavior) {
      behavior = "allow"
      try {
        await context.ask({
          permission: "claude_permission",
          patterns: [`${worker}:${permission.request_id}:${permission.tool_name}`],
          always: [],
          metadata: {
            worker,
            request_id: permission.request_id,
            tool_name: permission.tool_name,
            description: permission.description,
            input_preview: permission.input_preview,
          },
        })
      } catch {
        behavior = "deny"
      }
      decisions.set(permission.request_id, behavior)
    }
    try {
      await decidePermission(worker, permission.request_id, behavior, { signal: context.abort })
      handled.add(permission.request_id)
    } catch (error) {
      if (context.abort.aborted) throw error
      // Retry delivery on the next poll without prompting the user again.
    }
  }
}

const server: Plugin = async ({ directory }, rawOptions) => {
  const configured = optionsFrom(rawOptions)
  if (
    configured.picker &&
    (configured.permissionMode !== "bypass" || !configured.acceptDevelopmentChannelRisk)
  ) {
    throw new Error(
      "OpenClaude picker mode requires permissionMode=bypass and acceptDevelopmentChannelRisk=true because model providers cannot relay interactive Claude permissions",
    )
  }
  const picker: PickerBroker | undefined = configured.picker
    ? createPickerBroker({
        directory,
        worktreeMode: "current",
        permissionMode: "bypass",
        acceptDevelopmentChannelRisk: true,
        waitSeconds: configured.pickerWaitSeconds,
      })
    : undefined

  return {
    ...(picker
      ? {
          dispose: () => picker.close(),
          config(input) {
            input.provider ??= {}
            ;(input.provider as Record<string, unknown>)[picker.providerId] =
              pickerProviderConfig(picker)
            return Promise.resolve()
          },
          "chat.headers"(
            input: Parameters<NonNullable<Awaited<ReturnType<Plugin>>["chat.headers"]>>[0],
            output: Parameters<NonNullable<Awaited<ReturnType<Plugin>>["chat.headers"]>>[1],
          ) {
            if (input.model.providerID !== picker.providerId) return Promise.resolve()
            output.headers.authorization = `Bearer ${picker.token}`
            output.headers["x-openclaude-session-id"] = input.sessionID
            output.headers["x-openclaude-message-id"] = input.message.id
            output.headers["x-openclaude-agent"] = input.agent
            return Promise.resolve()
          },
        }
      : {}),
    tool: {
      claude_worker: tool({
        description:
          "Start, inspect, attach to, or stop a persistent Claude Code Channel worker. Use worktree_mode=current to share OpenCode's current worktree; claude lets Claude create one; external creates a deterministic Git worktree.",
        args: {
          action: z.enum(["start", "status", "list", "stop"]),
          worker: z.string().optional().describe("Worker name; defaults to one stable worker per cwd"),
          worktree_mode: z.enum(["current", "external", "claude"]).optional(),
          worktree_name: z.string().optional(),
          worktree_path: z.string().optional(),
          model: z.string().optional(),
          permission_mode: z
            .enum(["manual", "acceptEdits", "auto", "plan", "bypass"])
            .optional()
            .describe("bypass explicitly launches Claude with --dangerously-skip-permissions"),
          replace: z.boolean().optional(),
          fresh: z.boolean().optional(),
          accept_development_channel_risk: z
            .boolean()
            .optional()
            .describe("Explicitly confirm Claude's research-preview custom-channel warning"),
        },
        async execute(args, context) {
          const id = workerId(args.worker, configured.worker, context.directory)
          context.metadata({ title: `Claude worker: ${args.action} ${id}` })
          if (args.action === "list") {
            const workers = await listWorkerSnapshots()
            return workers.length ? workers.map(formatWorker).join("\n\n") : "No Claude workers found."
          }
          if (args.action === "status") {
            const worker = await workerSnapshot(id)
            return worker ? formatWorker(worker) : `Claude worker ${id} does not exist.`
          }
          if (args.action === "stop") {
            await context.ask({
              permission: "claude_worker",
              patterns: [`stop:${id}`],
              always: [],
              metadata: { worker: id, action: "stop" },
            })
            const worker = await stopWorker(id)
            return worker ? `Stopped ${id}. Its worktree was preserved.` : `Worker ${id} not found.`
          }

          await askForLaunchRisks(
            context,
            id,
            [
              args.permission_mode === "bypass" ? "bypass_permissions" : undefined,
              args.accept_development_channel_risk ? "accept_development_channel" : undefined,
              args.replace ? "replace_worker" : undefined,
              args.worktree_path ? `external_path:${args.worktree_path}` : undefined,
            ].filter((risk): risk is string => Boolean(risk)),
          )

          const worker = await startWorker({
            id,
            cwd: context.directory,
            worktreeMode: args.worktree_mode ?? configured.worktreeMode,
            ...(args.worktree_name ? { worktreeName: args.worktree_name } : {}),
            ...(args.worktree_path ? { externalWorktreePath: args.worktree_path } : {}),
            ...(args.model ?? configured.model ? { model: args.model ?? configured.model } : {}),
            ...(args.permission_mode ?? configured.permissionMode
              ? { permissionMode: args.permission_mode ?? configured.permissionMode }
              : {}),
            replace: args.replace ?? false,
            resume: args.fresh ? false : true,
            acceptDevelopmentChannelRisk:
              args.accept_development_channel_risk ?? configured.acceptDevelopmentChannelRisk,
          })
          const setup = worker.online
            ? "The local bridge is online. Claude delivery is confirmed only when this worker replies."
            : `Claude is probably waiting for first-run trust or development-channel consent. Attach with: ${attachCommand(worker)}`
          return `${formatWorker(worker)}\n${setup}`
        },
      }),

      claude_send: tool({
        description:
          "Send a conversational task to a persistent Claude Code worker. Claude retains session context and uses its normal Read/Edit/Bash/MCP tools in the selected cwd or worktree.",
        args: {
          prompt: z.string().min(1),
          worker: z.string().optional(),
          wait_seconds: z.number().min(0).max(1_800).optional(),
          start_if_missing: z.boolean().optional(),
          permission_mode: z
            .enum(["manual", "acceptEdits", "auto", "plan", "bypass"])
            .optional(),
        },
        async execute(args, context) {
          const id = workerId(args.worker, configured.worker, context.directory)
          context.metadata({ title: `Claude: sending to ${id}` })
          let worker = await workerSnapshot(id)
          if (worker?.owner?.kind === "opencode_picker") {
            throw new Error(
              `Claude worker ${id} is reserved for OpenCode picker session ${worker.owner.session_id}; send through model ${worker.owner.provider_id}/${worker.owner.model} instead`,
            )
          }
          const autoStart = args.start_if_missing ?? configured.autoStart
          if (!worker?.online && autoStart) {
            await askForLaunchRisks(
              context,
              id,
              args.permission_mode === "bypass" ? ["bypass_permissions"] : [],
            )
            worker = await startWorker({
              id,
              cwd: context.directory,
              worktreeMode: configured.worktreeMode,
              ...(args.permission_mode ?? configured.permissionMode
                ? { permissionMode: args.permission_mode ?? configured.permissionMode }
                : {}),
              ...(configured.model ? { model: configured.model } : {}),
              acceptDevelopmentChannelRisk: configured.acceptDevelopmentChannelRisk,
            })
          }
          if (!worker?.online) {
            const attach = worker ? ` Attach with: ${attachCommand(worker)}` : ""
            throw new Error(`Claude worker ${id} is offline.${attach}`)
          }
          const request = await sendMessage(id, args.prompt, { signal: context.abort })
          const waitSeconds = args.wait_seconds ?? configured.waitSeconds
          if (waitSeconds === 0) return `Sent to ${id}. Request id: ${request.id}`
          const handledPermissions = new Set<string>()
          const permissionDecisions = new Map<string, "allow" | "deny">()
          const result = await waitForRequest(id, request.id, {
            timeoutMs: waitSeconds * 1_000,
            signal: context.abort,
            onProgress(record) {
              const last = record.replies.at(-1)
              context.metadata({
                title: last?.kind === "progress" ? `Claude: ${last.text.slice(0, 60)}` : `Claude: ${record.phase}`,
                metadata: { worker: id, request_id: record.id, phase: record.phase },
              })
            },
            async onPoll() {
              await relayPendingPermissions(
                id,
                context,
                handledPermissions,
                permissionDecisions,
              )
            },
          })
          return {
            title: `Claude ${result.phase}`,
            output: formatRequest(result),
            metadata: { worker: id, request_id: result.id, phase: result.phase },
          }
        },
      }),

      claude_wait: tool({
        description: "Wait for an asynchronous Claude request and return any progress or final reply.",
        args: {
          request_id: z.string(),
          worker: z.string().optional(),
          wait_seconds: z.number().min(0).max(1_800).optional(),
        },
        async execute(args, context) {
          const id = workerId(args.worker, configured.worker, context.directory)
          const handledPermissions = new Set<string>()
          const permissionDecisions = new Map<string, "allow" | "deny">()
          const result = await waitForRequest(id, args.request_id, {
            timeoutMs: (args.wait_seconds ?? configured.waitSeconds) * 1_000,
            signal: context.abort,
            onPoll: () =>
              relayPendingPermissions(id, context, handledPermissions, permissionDecisions),
          })
          return formatRequest(result)
        },
      }),

      claude_permission: tool({
        description:
          "Explicitly allow or deny one pending Claude tool permission. Bypass-mode workers never create these requests.",
        args: {
          request_id: z.string().regex(/^[a-km-z]{5}$/),
          behavior: z.enum(["allow", "deny"]),
          worker: z.string().optional(),
        },
        async execute(args, context) {
          const id = workerId(args.worker, configured.worker, context.directory)
          if (args.behavior === "allow") {
            await context.ask({
              permission: "claude_permission",
              patterns: [`${id}:${args.request_id}:allow`],
              always: [],
              metadata: { worker: id, request_id: args.request_id },
            })
          }
          await decidePermission(id, args.request_id, args.behavior, { signal: context.abort })
          return `${args.behavior === "allow" ? "Allowed" : "Denied"} Claude permission ${args.request_id}.`
        },
      }),
    },
  }
}

const plugin: PluginModule & { id: string } = { id: "openclaude", server }
export default plugin
