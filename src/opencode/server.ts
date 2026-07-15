import { createHash } from "node:crypto"
import { basename } from "node:path"
import {
  type Plugin,
  type PluginModule,
  type PluginOptions,
  type ToolContext,
  tool,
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
  ProjectWorkerAccess,
  unavailableWorkerMessage,
  type WorkerRegistry,
} from "./project-workers.js"
import { createPickerBroker, type PickerBroker, pickerProviderConfig } from "./provider.js"

const z = tool.schema

export interface OpenClaudeServerRuntime extends WorkerRegistry {
  decidePermission: typeof decidePermission
  sendMessage: typeof sendMessage
  startWorker: typeof startWorker
  stopWorker: typeof stopWorker
  waitForRequest: typeof waitForRequest
}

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

const OPTION_KEYS = new Set([
  "worker",
  "autoStart",
  "permissionMode",
  "model",
  "worktreeMode",
  "waitSeconds",
  "acceptDevelopmentChannelRisk",
  "picker",
  "pickerWaitSeconds",
])
const PERMISSION_MODES = ["manual", "acceptEdits", "auto", "plan", "bypass"] as const
const WORKTREE_MODES = ["current", "external", "claude"] as const

function invalidOption(name: string, expected: string, value: unknown): never {
  throw new Error(
    `Invalid OpenClaude option ${name}=${JSON.stringify(value)}; expected ${expected}`,
  )
}

export function optionsFrom(raw?: PluginOptions): OpenClaudeOptions {
  for (const key of Object.keys(raw ?? {})) {
    if (!OPTION_KEYS.has(key)) invalidOption(key, "a supported option name", raw?.[key])
  }
  if (raw?.worker !== undefined && (typeof raw.worker !== "string" || !raw.worker.trim())) {
    invalidOption("worker", "a non-empty worker id", raw.worker)
  }
  if (raw?.autoStart !== undefined && typeof raw.autoStart !== "boolean") {
    invalidOption("autoStart", "a boolean", raw.autoStart)
  }
  if (
    raw?.permissionMode !== undefined &&
    (typeof raw.permissionMode !== "string" ||
      !PERMISSION_MODES.includes(raw.permissionMode as (typeof PERMISSION_MODES)[number]))
  ) {
    invalidOption("permissionMode", PERMISSION_MODES.join(" | "), raw.permissionMode)
  }
  if (raw?.model !== undefined && (typeof raw.model !== "string" || !raw.model.trim())) {
    invalidOption("model", "a non-empty Claude model or alias", raw.model)
  }
  if (
    raw?.worktreeMode !== undefined &&
    (typeof raw.worktreeMode !== "string" ||
      !WORKTREE_MODES.includes(raw.worktreeMode as (typeof WORKTREE_MODES)[number]))
  ) {
    invalidOption("worktreeMode", WORKTREE_MODES.join(" | "), raw.worktreeMode)
  }
  if (
    raw?.waitSeconds !== undefined &&
    (typeof raw.waitSeconds !== "number" ||
      !Number.isFinite(raw.waitSeconds) ||
      raw.waitSeconds < 0 ||
      raw.waitSeconds > 1_800)
  ) {
    invalidOption("waitSeconds", "a finite number from 0 through 1800", raw.waitSeconds)
  }
  if (
    raw?.acceptDevelopmentChannelRisk !== undefined &&
    typeof raw.acceptDevelopmentChannelRisk !== "boolean"
  ) {
    invalidOption("acceptDevelopmentChannelRisk", "a boolean", raw.acceptDevelopmentChannelRisk)
  }
  if (raw?.picker !== undefined && typeof raw.picker !== "boolean") {
    invalidOption("picker", "a boolean", raw.picker)
  }
  if (
    raw?.pickerWaitSeconds !== undefined &&
    (typeof raw.pickerWaitSeconds !== "number" ||
      !Number.isFinite(raw.pickerWaitSeconds) ||
      raw.pickerWaitSeconds < 1 ||
      raw.pickerWaitSeconds > 7_200)
  ) {
    invalidOption("pickerWaitSeconds", "a finite number from 1 through 7200", raw.pickerWaitSeconds)
  }

  const permissionMode = raw?.permissionMode as OpenClaudeOptions["permissionMode"]
  const worktreeMode = (raw?.worktreeMode ?? "current") as WorktreeMode
  return {
    autoStart: raw?.autoStart !== false,
    worktreeMode,
    waitSeconds: (raw?.waitSeconds as number | undefined) ?? 120,
    acceptDevelopmentChannelRisk: raw?.acceptDevelopmentChannelRisk === true,
    picker: raw?.picker === true,
    pickerWaitSeconds: (raw?.pickerWaitSeconds as number | undefined) ?? 1_800,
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

function workerId(
  explicit: string | undefined,
  configured: string | undefined,
  directory: string,
): string {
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
    activity.length
      ? `recent tools:\n${activity.map((line) => `- ${line}`).join("\n")}`
      : undefined,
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
  access: ProjectWorkerAccess,
  runtime: OpenClaudeServerRuntime,
  expectedGeneration: string,
): Promise<void> {
  const latest = await access.require(worker)
  if (latest.generation !== expectedGeneration) throw new Error(unavailableWorkerMessage(worker))
  for (const permission of latest.pending_permissions) {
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
      await runtime.decidePermission(worker, permission.request_id, behavior, {
        signal: context.abort,
        expectedGeneration,
      })
      handled.add(permission.request_id)
    } catch (error) {
      if (context.abort.aborted) throw error
      // Retry delivery on the next poll without prompting the user again.
    }
  }
}

const defaultRuntime: OpenClaudeServerRuntime = {
  decidePermission,
  listWorkerSnapshots,
  sendMessage,
  startWorker,
  stopWorker,
  waitForRequest,
  workerSnapshot,
}

export function createServer(runtime: OpenClaudeServerRuntime = defaultRuntime): Plugin {
  return async ({ directory }, rawOptions) => {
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
            worker: z
              .string()
              .optional()
              .describe("Worker name; defaults to one stable worker per cwd"),
            worktree_mode: z.enum(["current", "external", "claude"]).optional(),
            worktree_name: z
              .string()
              .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/)
              .optional()
              .describe("Claude worktree name; filesystem-safe name only, never a CLI flag"),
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
            const workerAccess = new ProjectWorkerAccess(context.directory, runtime)
            context.metadata({ title: `Claude worker: ${args.action} ${id}` })
            if (args.action === "list") {
              const workers = await workerAccess.list()
              return workers.length
                ? workers.map(formatWorker).join("\n\n")
                : "No Claude workers found."
            }
            if (args.action === "status") {
              return formatWorker(await workerAccess.require(id))
            }
            if (args.action === "stop") {
              const worker = await workerAccess.require(id)
              await context.ask({
                permission: "claude_worker",
                patterns: [`stop:${id}`],
                always: [],
                metadata: { worker: id, action: "stop" },
              })
              const stopped = await runtime.stopWorker(id, undefined, worker.generation)
              if (!stopped) throw new Error(unavailableWorkerMessage(id))
              return `Stopped ${id}. Its worktree was preserved.`
            }

            // A name already owned by another project must never reach the
            // manager's resume/replace path, which could disclose or stop it.
            const previous = await workerAccess.optional(id)
            const effectivePermissionMode = args.permission_mode ?? configured.permissionMode
            await askForLaunchRisks(
              context,
              id,
              [
                effectivePermissionMode === "bypass" ? "bypass_permissions" : undefined,
                args.accept_development_channel_risk ? "accept_development_channel" : undefined,
                args.replace ? "replace_worker" : undefined,
                args.worktree_path ? `external_path:${args.worktree_path}` : undefined,
              ].filter((risk): risk is string => Boolean(risk)),
            )

            const worker = await runtime.startWorker({
              id,
              cwd: context.directory,
              worktreeMode: args.worktree_mode ?? configured.worktreeMode,
              ...(args.worktree_name ? { worktreeName: args.worktree_name } : {}),
              ...(args.worktree_path ? { externalWorktreePath: args.worktree_path } : {}),
              ...((args.model ?? configured.model)
                ? { model: args.model ?? configured.model }
                : {}),
              ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
              replace: args.replace ?? false,
              resume: !args.fresh,
              acceptDevelopmentChannelRisk:
                args.accept_development_channel_risk ?? configured.acceptDevelopmentChannelRisk,
              expectedPreviousGeneration: previous?.generation ?? null,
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
            permission_mode: z.enum(["manual", "acceptEdits", "auto", "plan", "bypass"]).optional(),
          },
          async execute(args, context) {
            const id = workerId(args.worker, configured.worker, context.directory)
            const workerAccess = new ProjectWorkerAccess(context.directory, runtime)
            context.metadata({ title: `Claude: sending to ${id}` })
            let worker = await workerAccess.optional(id)
            if (worker?.owner?.kind === "opencode_picker") {
              throw new Error(
                `Claude worker ${id} is reserved for OpenCode picker session ${worker.owner.session_id}; send through model ${worker.owner.provider_id}/${worker.owner.model} instead`,
              )
            }
            const autoStart = args.start_if_missing ?? configured.autoStart
            if (!worker?.online && autoStart) {
              const effectivePermissionMode = args.permission_mode ?? configured.permissionMode
              await askForLaunchRisks(
                context,
                id,
                effectivePermissionMode === "bypass" ? ["bypass_permissions"] : [],
              )
              worker = await runtime.startWorker({
                id,
                cwd: context.directory,
                worktreeMode: configured.worktreeMode,
                ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
                ...(configured.model ? { model: configured.model } : {}),
                acceptDevelopmentChannelRisk: configured.acceptDevelopmentChannelRisk,
                expectedPreviousGeneration: worker?.generation ?? null,
              })
            }
            if (!worker?.online) {
              const attach = worker ? ` Attach with: ${attachCommand(worker)}` : ""
              throw new Error(`Claude worker ${id} is offline.${attach}`)
            }
            const generation = worker.generation
            const assertCurrentWorker = async () => {
              const latest = await workerAccess.require(id)
              if (latest.generation !== generation) throw new Error(unavailableWorkerMessage(id))
            }
            const request = await runtime.sendMessage(id, args.prompt, {
              signal: context.abort,
              expectedGeneration: generation,
            })
            const waitSeconds = args.wait_seconds ?? configured.waitSeconds
            if (waitSeconds === 0) return `Sent to ${id}. Request id: ${request.id}`
            const handledPermissions = new Set<string>()
            const permissionDecisions = new Map<string, "allow" | "deny">()
            const result = await runtime.waitForRequest(id, request.id, {
              timeoutMs: waitSeconds * 1_000,
              signal: context.abort,
              expectedGeneration: generation,
              onBeforePoll: assertCurrentWorker,
              onProgress(record) {
                const last = record.replies.at(-1)
                context.metadata({
                  title:
                    last?.kind === "progress"
                      ? `Claude: ${last.text.slice(0, 60)}`
                      : `Claude: ${record.phase}`,
                  metadata: { worker: id, request_id: record.id, phase: record.phase },
                })
              },
              async onPoll() {
                await relayPendingPermissions(
                  id,
                  context,
                  handledPermissions,
                  permissionDecisions,
                  workerAccess,
                  runtime,
                  generation,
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
          description:
            "Wait for an asynchronous Claude request and return any progress or final reply.",
          args: {
            request_id: z.string(),
            worker: z.string().optional(),
            wait_seconds: z.number().min(0).max(1_800).optional(),
          },
          async execute(args, context) {
            const id = workerId(args.worker, configured.worker, context.directory)
            const workerAccess = new ProjectWorkerAccess(context.directory, runtime)
            const worker = await workerAccess.require(id)
            const assertCurrentWorker = async () => {
              const latest = await workerAccess.require(id)
              if (latest.generation !== worker.generation) {
                throw new Error(unavailableWorkerMessage(id))
              }
            }
            const handledPermissions = new Set<string>()
            const permissionDecisions = new Map<string, "allow" | "deny">()
            const result = await runtime.waitForRequest(id, args.request_id, {
              timeoutMs: (args.wait_seconds ?? configured.waitSeconds) * 1_000,
              signal: context.abort,
              expectedGeneration: worker.generation,
              onBeforePoll: assertCurrentWorker,
              onPoll: () =>
                relayPendingPermissions(
                  id,
                  context,
                  handledPermissions,
                  permissionDecisions,
                  workerAccess,
                  runtime,
                  worker.generation,
                ),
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
            const workerAccess = new ProjectWorkerAccess(context.directory, runtime)
            const worker = await workerAccess.require(id)
            if (args.behavior === "allow") {
              await context.ask({
                permission: "claude_permission",
                patterns: [`${id}:${args.request_id}:allow`],
                always: [],
                metadata: { worker: id, request_id: args.request_id },
              })
            }
            const latest = await workerAccess.require(id)
            if (latest.generation !== worker.generation) {
              throw new Error(unavailableWorkerMessage(id))
            }
            await runtime.decidePermission(id, args.request_id, args.behavior, {
              signal: context.abort,
              expectedGeneration: worker.generation,
            })
            return `${args.behavior === "allow" ? "Allowed" : "Denied"} Claude permission ${args.request_id}.`
          },
        }),
      },
    }
  }
}

const plugin: PluginModule & { id: string } = { id: "openclaude", server: createServer() }
export default plugin
