import { OpenClaudeHttpError } from "../client.js"
import { attachCommand } from "../manager.js"
import { formatRequest, formatWorker } from "../shared/format.js"
import { permissionIdentity } from "../shared/permission.js"
import { ProjectWorkerAccess, unavailableWorkerMessage } from "../shared/project-workers.js"
import { workerId } from "../shared/worker-id.js"
import { defaultWorkerRuntime, type WorkerRuntime } from "../shared/worker-runtime.js"
import type { PermissionRequest, WorktreeMode } from "../types.js"
import type { PiDialogOptions, PiExtensionAPI, PiExtensionContext, PiZodType } from "./pi-types.js"

export interface OmpToolsConfig {
  worker?: string
  autoStart: boolean
  permissionMode?: "manual" | "acceptEdits" | "auto" | "plan" | "bypass"
  model?: string
  worktreeMode: WorktreeMode
  waitSeconds: number
  acceptDevelopmentChannelRisk: boolean
}

const PERMISSION_MODES = ["manual", "acceptEdits", "auto", "plan", "bypass"] as const
const WORKTREE_MODES = ["current", "external", "claude"] as const
const WORKTREE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const PERMISSION_ID_PATTERN = /^[a-km-z]{5}$/

type PermissionMode = (typeof PERMISSION_MODES)[number]

function invalidArgument(name: string, expected: string): never {
  throw new Error(`Invalid ${name}; expected ${expected}`)
}

function optionalString(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string" || !value.trim()) invalidArgument(name, "a non-empty string")
  return value
}

function optionalBoolean(args: Record<string, unknown>, name: string): boolean | undefined {
  const value = args[name]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "boolean") invalidArgument(name, "a boolean")
  return value
}

function optionalNumber(
  args: Record<string, unknown>,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const value = args[name]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    invalidArgument(name, `a finite number from ${min} through ${max}`)
  }
  return value
}

function optionalEnum<T extends string>(
  args: Record<string, unknown>,
  name: string,
  values: readonly T[],
): T | undefined {
  const value = args[name]
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string" || !values.includes(value as T)) {
    invalidArgument(name, values.join(" | "))
  }
  return value as T
}

function record(params: unknown): Record<string, unknown> {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new Error("tool arguments must be an object")
  }
  return params as Record<string, unknown>
}

function dialogOptions(signal: AbortSignal | undefined): PiDialogOptions | undefined {
  return signal ? { signal } : undefined
}

async function confirmLaunchRisks(
  ctx: PiExtensionContext,
  worker: string,
  risks: string[],
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!risks.length) return
  if (!ctx.hasUI) {
    throw new Error(
      `Claude worker ${worker} requires interactive confirmation for: ${risks.join(", ")}`,
    )
  }
  const confirmed = await ctx.ui
    .confirm(
      "Claude worker launch risk",
      `Worker ${worker} requests: ${risks.join(", ")}. Continue?`,
      dialogOptions(signal),
    )
    .catch(() => false)
  if (!confirmed) {
    throw new Error(`Launch of Claude worker ${worker} was declined (${risks.join(", ")})`)
  }
}

interface RelayState {
  handled: Set<string>
  decisions: Map<string, "allow" | "deny">
  prompts: Map<string, Promise<"allow" | "deny">>
}

// Concurrent claude_send / claude_wait calls poll the same worker's shared
// pending-permission list. A per-worker+generation coordinator makes them share
// one confirmation dialog and one decision per request id, so a permission is
// never double-prompted and two loops cannot apply conflicting behaviors.
const relayStates = new Map<string, RelayState>()

function relayStateFor(worker: string, generation: string): RelayState {
  const key = `${worker}\0${generation}`
  const existing = relayStates.get(key)
  if (existing) return existing
  // A replaced worker (new generation) invalidates any prior decisions.
  for (const other of relayStates.keys()) {
    if (other.startsWith(`${worker}\0`)) relayStates.delete(other)
  }
  const state: RelayState = { handled: new Set(), decisions: new Map(), prompts: new Map() }
  relayStates.set(key, state)
  return state
}

async function decideBehavior(
  state: RelayState,
  ctx: PiExtensionContext,
  worker: string,
  permission: PermissionRequest,
  permissionKey: string,
  signal: AbortSignal | undefined,
): Promise<"allow" | "deny"> {
  const cached = state.decisions.get(permissionKey)
  if (cached) return cached
  const inFlight = state.prompts.get(permissionKey)
  if (inFlight) return inFlight
  const prompt = (async (): Promise<"allow" | "deny"> => {
    // Fail closed: without an interactive surface (print/RPC/subagents) a
    // native Claude permission is denied, never silently allowed.
    if (!ctx.hasUI) return "deny"
    const allowed = await ctx.ui
      .confirm(
        `Claude permission: ${permission.tool_name}`,
        [
          permission.description,
          permission.input_preview,
          `Allow worker ${worker} to run ${permission.tool_name}?`,
        ]
          .filter(Boolean)
          .join("\n\n"),
        dialogOptions(signal),
      )
      .catch(() => false)
    return allowed ? "allow" : "deny"
  })()
  state.prompts.set(permissionKey, prompt)
  try {
    const behavior = await prompt
    state.decisions.set(permissionKey, behavior)
    return behavior
  } finally {
    state.prompts.delete(permissionKey)
  }
}

async function relayPendingPermissions(
  worker: string,
  ctx: PiExtensionContext,
  access: ProjectWorkerAccess,
  runtime: WorkerRuntime,
  expectedGeneration: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const latest = await access.require(worker)
  if (latest.generation !== expectedGeneration) throw new Error(unavailableWorkerMessage(worker))
  const state = relayStateFor(worker, expectedGeneration)
  const activeKeys = new Set(latest.pending_permissions.map(permissionIdentity))
  for (const key of state.handled) {
    if (!activeKeys.has(key)) state.handled.delete(key)
  }
  for (const key of state.decisions.keys()) {
    if (!activeKeys.has(key) && !state.prompts.has(key)) state.decisions.delete(key)
  }
  for (const permission of latest.pending_permissions) {
    const permissionKey = permissionIdentity(permission)
    if (state.handled.has(permissionKey)) continue
    const behavior = await decideBehavior(state, ctx, worker, permission, permissionKey, signal)
    // Claim delivery before awaiting transport so concurrent pollers cannot
    // enqueue the same allow/deny twice. Release the claim on cancellation as
    // well: Channel claims permission ids atomically, so a retry either applies
    // the cached verdict or observes that the permission already disappeared.
    if (state.handled.has(permissionKey)) continue
    state.handled.add(permissionKey)
    try {
      await runtime.decidePermission(worker, permission.request_id, behavior, {
        ...(signal ? { signal } : {}),
        expectedGeneration,
      })
    } catch (error) {
      if (signal?.aborted) {
        state.handled.delete(permissionKey)
        throw error
      }
      // A stale or unknown permission id is terminal: the worker already moved
      // past it, so stop re-delivering. Other transport errors retry next poll.
      if (error instanceof OpenClaudeHttpError && error.status === 404) {
        continue
      }
      state.handled.delete(permissionKey)
    }
  }
}

export function registerWorkerTools(
  pi: PiExtensionAPI,
  config: OmpToolsConfig,
  runtime: WorkerRuntime = defaultWorkerRuntime,
): void {
  const z = pi.zod
  const optional = (type: PiZodType) => type.optional()

  pi.registerTool({
    name: "claude_worker",
    label: "Claude worker",
    loadMode: "essential",
    description:
      "Start, inspect, list, or stop a persistent Claude Code Channel worker. Use worktree_mode=current to share the current worktree; claude lets Claude create one; external creates a deterministic Git worktree.",
    approval: "exec",
    parameters: z.object({
      action: z.enum(["start", "status", "list", "stop"]),
      worker: optional(z.string()).describe("Worker name; defaults to one stable worker per cwd"),
      worktree_mode: optional(z.enum(["current", "external", "claude"])),
      worktree_name: optional(z.string()).describe(
        "Claude worktree name; filesystem-safe name only, never a CLI flag",
      ),
      worktree_path: optional(z.string()),
      model: optional(z.string()),
      permission_mode: optional(
        z.enum(["manual", "acceptEdits", "auto", "plan", "bypass"]),
      ).describe("bypass explicitly launches Claude with --dangerously-skip-permissions"),
      replace: optional(z.boolean()),
      fresh: optional(z.boolean()),
      accept_development_channel_risk: optional(z.boolean()).describe(
        "Explicitly confirm Claude's research-preview custom-channel warning",
      ),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const args = record(params)
      const action = optionalEnum(args, "action", ["start", "status", "list", "stop"] as const)
      if (!action) invalidArgument("action", "start | status | list | stop")
      const id = workerId(optionalString(args, "worker"), config.worker, ctx.cwd)
      const workerAccess = new ProjectWorkerAccess(ctx.cwd, runtime)

      if (action === "list") {
        const workers = await workerAccess.list()
        const text = workers.length
          ? workers.map(formatWorker).join("\n\n")
          : "No Claude workers found."
        return { content: [{ type: "text", text }] }
      }
      if (action === "status") {
        return { content: [{ type: "text", text: formatWorker(await workerAccess.require(id)) }] }
      }
      if (action === "stop") {
        const worker = await workerAccess.require(id)
        // Stopping fences the worker's generation, kills its tmux session, and
        // fails its active request. Gate it like the OpenCode plugin does, and
        // fail closed without an interactive surface.
        if (!ctx.hasUI) {
          throw new Error(`Stopping Claude worker ${id} requires interactive confirmation`)
        }
        const confirmed = await ctx.ui
          .confirm(
            "Stop Claude worker",
            `Stop worker ${id}? Its active request will fail; the worktree is preserved.`,
            dialogOptions(signal),
          )
          .catch(() => false)
        if (!confirmed) throw new Error(`Stop of Claude worker ${id} was declined`)
        const stopped = await runtime.stopWorker(id, undefined, worker.generation)
        if (!stopped) throw new Error(unavailableWorkerMessage(id))
        return {
          content: [{ type: "text", text: `Stopped ${id}. Its worktree was preserved.` }],
        }
      }

      const worktreeName = optionalString(args, "worktree_name")
      if (worktreeName && !WORKTREE_NAME_PATTERN.test(worktreeName)) {
        invalidArgument("worktree_name", "a filesystem-safe worktree name")
      }
      const worktreePath = optionalString(args, "worktree_path")
      const replace = optionalBoolean(args, "replace") ?? false
      const fresh = optionalBoolean(args, "fresh") ?? false
      const acceptRisk = optionalBoolean(args, "accept_development_channel_risk")
      const effectiveAcceptRisk = acceptRisk ?? config.acceptDevelopmentChannelRisk
      const permissionMode =
        optionalEnum(args, "permission_mode", PERMISSION_MODES) ?? config.permissionMode
      const model = optionalString(args, "model") ?? config.model

      // A name already owned by another project must never reach the
      // manager's resume/replace path, which could disclose or stop it.
      const previous = await workerAccess.optional(id)
      await confirmLaunchRisks(
        ctx,
        id,
        [
          permissionMode === "bypass" ? "bypass_permissions" : undefined,
          effectiveAcceptRisk ? "accept_development_channel" : undefined,
          replace ? "replace_worker" : undefined,
          worktreePath ? `external_path:${worktreePath}` : undefined,
        ].filter((risk): risk is string => Boolean(risk)),
        signal,
      )

      const worker = await runtime.startWorker({
        id,
        cwd: ctx.cwd,
        worktreeMode: optionalEnum(args, "worktree_mode", WORKTREE_MODES) ?? config.worktreeMode,
        ...(worktreeName ? { worktreeName } : {}),
        ...(worktreePath ? { externalWorktreePath: worktreePath } : {}),
        ...(model ? { model } : {}),
        ...(permissionMode ? { permissionMode } : {}),
        replace,
        resume: !fresh,
        acceptDevelopmentChannelRisk: effectiveAcceptRisk,
        ...(signal ? { signal } : {}),
        expectedPreviousGeneration: previous?.generation ?? null,
      })
      const setup = worker.online
        ? "The local bridge is online. Claude delivery is confirmed only when this worker replies."
        : `Claude is probably waiting for first-run trust or development-channel consent. Attach with: ${attachCommand(worker)}`
      return { content: [{ type: "text", text: `${formatWorker(worker)}\n${setup}` }] }
    },
  })

  pi.registerTool({
    name: "claude_send",
    label: "Claude send",
    loadMode: "essential",
    description:
      "Send a conversational task to a persistent Claude Code worker. Claude retains session context and uses its normal Read/Edit/Bash/MCP tools in the selected cwd or worktree.",
    approval: "exec",
    parameters: z.object({
      prompt: z.string().min(1),
      worker: optional(z.string()),
      wait_seconds: optional(z.number().min(0).max(1_800)),
      start_if_missing: optional(z.boolean()),
      permission_mode: optional(z.enum(["manual", "acceptEdits", "auto", "plan", "bypass"])),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const args = record(params)
      const prompt = optionalString(args, "prompt")
      if (!prompt) invalidArgument("prompt", "a non-empty prompt")
      const id = workerId(optionalString(args, "worker"), config.worker, ctx.cwd)
      const workerAccess = new ProjectWorkerAccess(ctx.cwd, runtime)

      let worker = await workerAccess.optional(id)
      if (worker?.owner) {
        throw new Error(
          `Claude worker ${id} is reserved for picker session ${worker.owner.session_id}; send through model ${worker.owner.provider_id}/${worker.owner.model} instead`,
        )
      }
      const autoStart = optionalBoolean(args, "start_if_missing") ?? config.autoStart
      if (!worker?.online && autoStart) {
        const permissionMode =
          optionalEnum(args, "permission_mode", PERMISSION_MODES) ?? config.permissionMode
        await confirmLaunchRisks(
          ctx,
          id,
          [
            permissionMode === "bypass" ? "bypass_permissions" : undefined,
            config.acceptDevelopmentChannelRisk ? "accept_development_channel" : undefined,
          ].filter((risk): risk is string => Boolean(risk)),
          signal,
        )
        worker = await runtime.startWorker({
          id,
          cwd: ctx.cwd,
          worktreeMode: config.worktreeMode,
          ...(permissionMode ? { permissionMode: permissionMode as PermissionMode } : {}),
          ...(config.model ? { model: config.model } : {}),
          acceptDevelopmentChannelRisk: config.acceptDevelopmentChannelRisk,
          ...(signal ? { signal } : {}),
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
      const request = await runtime.sendMessage(id, prompt, {
        ...(signal ? { signal } : {}),
        expectedGeneration: generation,
      })
      const waitSeconds = optionalNumber(args, "wait_seconds", 0, 1_800) ?? config.waitSeconds
      if (waitSeconds === 0) {
        return {
          content: [{ type: "text", text: `Sent to ${id}. Request id: ${request.id}` }],
          details: { worker: id, request_id: request.id },
        }
      }
      const result = await runtime.waitForRequest(id, request.id, {
        timeoutMs: waitSeconds * 1_000,
        ...(signal ? { signal } : {}),
        expectedGeneration: generation,
        onBeforePoll: assertCurrentWorker,
        onProgress(recordUpdate) {
          const last = recordUpdate.replies.at(-1)
          onUpdate?.({
            content: [
              {
                type: "text",
                text:
                  last?.kind === "progress"
                    ? `Claude: ${last.text.slice(0, 200)}`
                    : `Claude: ${recordUpdate.phase}`,
              },
            ],
          })
        },
        onPoll: () => relayPendingPermissions(id, ctx, workerAccess, runtime, generation, signal),
      })
      return {
        content: [{ type: "text", text: formatRequest(result) }],
        details: { worker: id, request_id: result.id, phase: result.phase },
      }
    },
  })

  pi.registerTool({
    name: "claude_wait",
    label: "Claude wait",
    loadMode: "essential",
    description: "Wait for an asynchronous Claude request and return any progress or final reply.",
    approval: "read",
    parameters: z.object({
      request_id: z.string(),
      worker: optional(z.string()),
      wait_seconds: optional(z.number().min(0).max(1_800)),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const args = record(params)
      const requestId = optionalString(args, "request_id")
      if (!requestId) invalidArgument("request_id", "a request id")
      const id = workerId(optionalString(args, "worker"), config.worker, ctx.cwd)
      const workerAccess = new ProjectWorkerAccess(ctx.cwd, runtime)
      const worker = await workerAccess.require(id)
      const assertCurrentWorker = async () => {
        const latest = await workerAccess.require(id)
        if (latest.generation !== worker.generation) throw new Error(unavailableWorkerMessage(id))
      }
      const result = await runtime.waitForRequest(id, requestId, {
        timeoutMs: (optionalNumber(args, "wait_seconds", 0, 1_800) ?? config.waitSeconds) * 1_000,
        ...(signal ? { signal } : {}),
        expectedGeneration: worker.generation,
        onBeforePoll: assertCurrentWorker,
        onPoll: () =>
          relayPendingPermissions(id, ctx, workerAccess, runtime, worker.generation, signal),
      })
      return {
        content: [{ type: "text", text: formatRequest(result) }],
        details: { worker: id, request_id: result.id, phase: result.phase },
      }
    },
  })

  pi.registerTool({
    name: "claude_permission",
    label: "Claude permission",
    loadMode: "essential",
    description:
      "Explicitly allow or deny one pending Claude tool permission. Bypass-mode workers never create these requests.",
    approval: "write",
    parameters: z.object({
      request_id: z.string().regex(PERMISSION_ID_PATTERN),
      behavior: z.enum(["allow", "deny"]),
      worker: optional(z.string()),
    }),
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const args = record(params)
      const requestId = optionalString(args, "request_id")
      if (!requestId || !PERMISSION_ID_PATTERN.test(requestId)) {
        invalidArgument("request_id", "a five-letter permission id")
      }
      const behavior = optionalEnum(args, "behavior", ["allow", "deny"] as const)
      if (!behavior) invalidArgument("behavior", "allow | deny")
      const id = workerId(optionalString(args, "worker"), config.worker, ctx.cwd)
      const workerAccess = new ProjectWorkerAccess(ctx.cwd, runtime)
      const worker = await workerAccess.require(id)
      if (behavior === "allow") {
        if (!ctx.hasUI) {
          throw new Error("Allowing a Claude permission requires interactive confirmation")
        }
        const confirmed = await ctx.ui
          .confirm(
            "Allow Claude permission",
            `Allow pending Claude permission ${requestId} on worker ${id}?`,
            dialogOptions(signal),
          )
          .catch(() => false)
        if (!confirmed) throw new Error(`Claude permission ${requestId} was not approved`)
      }
      const latest = await workerAccess.require(id)
      if (latest.generation !== worker.generation) throw new Error(unavailableWorkerMessage(id))
      await runtime.decidePermission(id, requestId, behavior, {
        ...(signal ? { signal } : {}),
        expectedGeneration: worker.generation,
      })
      return {
        content: [
          {
            type: "text",
            text: `${behavior === "allow" ? "Allowed" : "Denied"} Claude permission ${requestId}.`,
          },
        ],
      }
    },
  })
}
