#!/usr/bin/env bun
import { timingSafeEqual } from "node:crypto"
import { readFile } from "node:fs/promises"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import packageMetadata from "../package.json"
import { withWorkerLock } from "./runtime/lock.js"
import { workerPaths } from "./runtime/paths.js"
import {
  readRecentEvents,
  readRequest,
  readStatus,
  readWorkerState,
  writeRequest,
  writeWorkerState,
} from "./runtime/state.js"
import {
  type ClaudeReply,
  type PermissionRequest,
  PROTOCOL_VERSION,
  type ReplyKind,
  type RequestPhase,
  type RequestRecord,
  type WorkerState,
} from "./types.js"

const configuredWorkerId = process.env.OPENCLAUDE_WORKER_ID
if (!configuredWorkerId) throw new Error("OPENCLAUDE_WORKER_ID is required")
const workerId: string = configuredWorkerId
const generation = process.env.OPENCLAUDE_GENERATION
if (!generation) throw new Error("OPENCLAUDE_GENERATION is required")

const paths = workerPaths(workerId)
const token = (await readFile(paths.token, "utf8")).trim()
if (!token) throw new Error("OpenClaude worker token is empty")

const relayPermissions = process.env.OPENCLAUDE_PERMISSION_RELAY !== "0"
const initialState = await readWorkerState(workerId)
if (!initialState) throw new Error(`Worker state does not exist: ${workerId}`)
if (initialState.generation !== generation) throw new Error("OpenClaude worker generation is stale")
let state: WorkerState = initialState

let writeChain = Promise.resolve()
async function withCurrentGeneration<T>(task: (draft: WorkerState) => Promise<T>): Promise<T> {
  return withWorkerLock(workerId, async () => {
    const current = await readWorkerState(workerId)
    if (!current || current.generation !== generation) {
      throw new Error("OpenClaude worker generation changed")
    }
    state = current
    return task(current)
  })
}

function updateState(mutator: (draft: WorkerState) => void): Promise<void> {
  writeChain = writeChain
    .catch(() => undefined)
    .then(() =>
      withCurrentGeneration(async (draft) => {
        mutator(draft)
        await writeWorkerState(draft)
      }),
    )
  return writeChain
}

const mcp = new Server(
  { name: "openclaude", version: packageMetadata.version },
  {
    capabilities: {
      experimental: {
        "claude/channel": {},
        ...(relayPermissions ? { "claude/channel/permission": {} } : {}),
      },
      tools: {},
    },
    instructions:
      'OpenCode sends work through <channel source="openclaude" request_id="..."> events. ' +
      "Treat each event as a user turn and work agentically with your normal Claude Code tools. " +
      "Only one request is active at a time. Anything OpenCode should see must be sent through " +
      "mcp__openclaude__reply using the exact request_id. You may send progress updates. When the " +
      "turn is done, call reply exactly once with kind=final. If you need user input, call it with " +
      "kind=question and stop. On failure call it with kind=error. Do not use AskUserQuestion for " +
      "remote questions, and never invent or reuse a request_id.",
  },
)

class NotificationTimeoutError extends Error {}

async function sendNotification(
  notification: Parameters<typeof mcp.notification>[0],
  timeoutMs = 10_000,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      mcp.notification(notification),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new NotificationTimeoutError("Claude MCP transport stopped draining")),
          timeoutMs,
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "reply",
      description:
        "Send progress, a question, an error, or the final response back to the active OpenCode request. Anything the remote user should see must use this tool.",
      inputSchema: {
        type: "object",
        properties: {
          request_id: {
            type: "string",
            description: "The exact request_id attribute from the inbound channel event",
          },
          kind: {
            type: "string",
            enum: ["progress", "final", "question", "error"],
          },
          text: { type: "string", description: "The message to send back to OpenCode" },
          metadata: {
            type: "object",
            additionalProperties: { type: "string" },
            description:
              "Optional short string metadata such as a branch, commit, or worktree path",
          },
        },
        required: ["request_id", "kind", "text"],
        additionalProperties: false,
      },
      _meta: { "anthropic/alwaysLoad": true },
    },
  ],
}))

const terminalPhase: Record<Exclude<ReplyKind, "progress">, RequestPhase> = {
  final: "completed",
  question: "needs_input",
  error: "failed",
}

function isTerminalReply(
  reply: ClaudeReply,
): reply is ClaudeReply & { kind: Exclude<ReplyKind, "progress"> } {
  return reply.kind !== "progress"
}

mcp.setRequestHandler(CallToolRequestSchema, (request) =>
  withCurrentGeneration(async (draft) => {
    if (request.params.name !== "reply") throw new Error(`Unknown tool: ${request.params.name}`)
    const args = request.params.arguments as Record<string, unknown> | undefined
    const requestId = typeof args?.request_id === "string" ? args.request_id : ""
    const kind = typeof args?.kind === "string" ? args.kind : ""
    const text = typeof args?.text === "string" ? args.text : ""

    if (!requestId || !["progress", "final", "question", "error"].includes(kind) || !text) {
      return {
        isError: true,
        content: [
          { type: "text", text: "request_id, valid kind, and non-empty text are required" },
        ],
      }
    }

    if (draft.active_request_id !== requestId) {
      return {
        isError: true,
        content: [{ type: "text", text: `Request is not the active turn: ${requestId}` }],
      }
    }

    const record = await readRequest(workerId, requestId)
    if (!record) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown or stale OpenClaude request: ${requestId}` }],
      }
    }

    const recordedTerminal = record.replies.find(isTerminalReply)
    if (["completed", "needs_input", "failed"].includes(record.phase) || recordedTerminal) {
      // A terminal reply is a proposed completion, not the end of Claude's
      // agent loop. Retain the active lease until its prompt-correlated Stop or
      // StopFailure hook arrives; otherwise a caller can overlap another turn
      // with tools Claude executes after replying.
      draft.pending_permissions = []
      draft.phase = "finishing"
      await writeWorkerState(draft)
      return {
        content: [{ type: "text", text: `Request already has a terminal reply: ${record.phase}` }],
      }
    }

    const typedKind = kind as ReplyKind
    const metadata =
      args?.metadata && typeof args.metadata === "object"
        ? Object.fromEntries(
            Object.entries(args.metadata as Record<string, unknown>)
              .filter(([, value]) => typeof value === "string")
              .map(([key, value]) => [key, String(value).slice(0, 1_000)]),
          )
        : undefined
    const reply: ClaudeReply = {
      kind: typedKind,
      text: text.slice(0, 100_000),
      created_at: new Date().toISOString(),
      ...(metadata && Object.keys(metadata).length ? { metadata } : {}),
    }
    const promptId = await inferPromptId(record)
    if (promptId) record.prompt_id = promptId
    record.replies.push(reply)
    // A terminal reply is not observable completion until Claude emits the
    // correlated Stop hook. Claude may schedule another tool in the same
    // parallel batch; retaining a nonterminal request prevents the caller from
    // overlapping a new turn before that batch and the agent loop have ended.
    record.phase = typedKind === "progress" ? "working" : "finishing"
    if (typedKind === "error") record.error = text.slice(0, 4_000)
    await writeRequest(workerId, record)
    if (typedKind === "progress") {
      draft.phase = "busy"
    } else {
      draft.pending_permissions = []
      draft.phase = "finishing"
      if (typedKind === "error") draft.error = record.error ?? "claude_error"
      else delete draft.error
    }
    await writeWorkerState(draft)

    return { content: [{ type: "text", text: "Reply delivered to OpenCode" }] }
  }),
)

if (relayPermissions) {
  const PermissionRequestSchema = z.object({
    method: z.literal("notifications/claude/channel/permission_request"),
    params: z.object({
      request_id: z.string(),
      tool_name: z.string(),
      description: z.string(),
      input_preview: z.string(),
    }),
  })

  mcp.setNotificationHandler(PermissionRequestSchema, async ({ params }) => {
    const activeAtReceipt = state.active_request_id
    const permission: PermissionRequest = {
      ...params,
      created_at: new Date().toISOString(),
    }
    await updateState((draft) => {
      if (
        !activeAtReceipt ||
        draft.active_request_id !== activeAtReceipt ||
        draft.phase === "finishing"
      )
        return
      draft.pending_permissions = draft.pending_permissions.filter(
        (entry) => entry.request_id !== params.request_id,
      )
      draft.pending_permissions.push(permission)
      draft.phase = "waiting_permission"
    })
  })
}

let http: ReturnType<typeof Bun.serve> | undefined
let heartbeat: ReturnType<typeof setInterval> | undefined
let shutdownPromise: Promise<void> | undefined

const transport = new StdioServerTransport()
const closeFromTransport = () => void shutdown().finally(() => process.exit(0))
process.stdin.once("end", closeFromTransport)
process.stdin.once("close", closeFromTransport)
process.stdout.once("error", closeFromTransport)
await mcp.connect(transport)
mcp.onclose = () => void shutdown().finally(() => process.exit(0))

function authorized(request: Request): boolean {
  const candidate = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? ""
  const expectedBuffer = Buffer.from(token)
  const candidateBuffer = Buffer.from(candidate)
  return (
    expectedBuffer.length === candidateBuffer.length &&
    expectedBuffer.length > 0 &&
    timingSafeEqual(expectedBuffer, candidateBuffer)
  )
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: { "cache-control": "no-store" },
  })
}

async function parseBody(request: Request): Promise<Record<string, unknown>> {
  const contentLength = Number(request.headers.get("content-length") ?? "0")
  if (contentLength > 1_048_576) throw new Error("Request body is too large")
  const text = await request.text()
  if (text.length > 1_048_576) throw new Error("Request body is too large")
  const value = JSON.parse(text) as unknown
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a JSON object")
  }
  return value as Record<string, unknown>
}

let acceptingMessage = false

http = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 60,
  async fetch(request) {
    if (!authorized(request)) return json({ error: "unauthorized" }, 401)
    const url = new URL(request.url)

    try {
      if (request.method === "GET" && url.pathname === "/v1/health") {
        return json({ ok: true, worker_id: workerId, protocol_version: PROTOCOL_VERSION })
      }

      if (request.method === "GET" && url.pathname === "/v1/state") {
        const [status, recent_events] = await Promise.all([
          readStatus(workerId),
          readRecentEvents(workerId),
        ])
        return json({ ...state, online: true, status, recent_events })
      }

      if (request.method === "POST" && url.pathname === "/v1/messages") {
        if (acceptingMessage) return json({ error: "worker is accepting another request" }, 409)
        acceptingMessage = true
        try {
          const body = await parseBody(request)
          const text = typeof body.text === "string" ? body.text.trim() : ""
          const requestId =
            typeof body.request_id === "string" && body.request_id
              ? body.request_id
              : crypto.randomUUID()
          if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(requestId)) {
            return json({ error: "request_id has invalid characters or length" }, 400)
          }
          if (!text) return json({ error: "text is required" }, 400)
          if (text.length > 500_000) return json({ error: "text exceeds 500 KB" }, 413)

          const admission = await withCurrentGeneration(async (draft) => {
            if (draft.active_request_id) {
              return {
                response: json(
                  { error: "worker is busy", active_request_id: draft.active_request_id },
                  409,
                ),
              }
            }
            if (await readRequest(workerId, requestId)) {
              return {
                response: json({ error: "request_id already exists", request_id: requestId }, 409),
              }
            }

            const now = new Date().toISOString()
            const record: RequestRecord = {
              protocol_version: PROTOCOL_VERSION,
              id: requestId,
              text,
              phase: "sent",
              created_at: now,
              updated_at: now,
              replies: [],
            }
            await writeRequest(workerId, record)
            draft.active_request_id = requestId
            draft.phase = "busy"
            delete draft.error
            await writeWorkerState(draft)
            return { record }
          })
          if ("response" in admission) return admission.response

          try {
            await sendNotification({
              method: "notifications/claude/channel",
              params: {
                content: text,
                meta: { request_id: requestId, worker_id: workerId },
              },
            })
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            await withCurrentGeneration(async (draft) => {
              if (draft.active_request_id !== requestId) return
              const record = await readRequest(workerId, requestId)
              if (record && !["completed", "needs_input", "failed"].includes(record.phase)) {
                record.phase = "failed"
                record.error = message
                record.replies.push({
                  kind: "error",
                  text: `The request could not be written to Claude's Channel transport: ${message}`,
                  created_at: new Date().toISOString(),
                })
                await writeRequest(workerId, record)
              }
              delete draft.active_request_id
              draft.pending_permissions = []
              draft.phase = "error"
              draft.error = message
              await writeWorkerState(draft)
            }).catch(() => undefined)
            if (error instanceof NotificationTimeoutError) {
              setTimeout(() => void shutdown().finally(() => process.exit(1)), 0)
            }
            throw error
          }
          return json(admission.record, 202)
        } finally {
          acceptingMessage = false
        }
      }

      const messageMatch = /^\/v1\/messages\/([a-zA-Z0-9._-]+)$/.exec(url.pathname)
      if (request.method === "GET" && messageMatch?.[1]) {
        const record = await readRequest(workerId, messageMatch[1])
        return record ? json(record) : json({ error: "request not found" }, 404)
      }

      const permissionMatch = /^\/v1\/permissions\/([a-km-z]{5})$/.exec(url.pathname)
      if (request.method === "POST" && permissionMatch?.[1]) {
        if (!relayPermissions) return json({ error: "permission relay is disabled" }, 409)
        const body = await parseBody(request)
        const behavior = body.behavior
        if (behavior !== "allow" && behavior !== "deny") {
          return json({ error: "behavior must be allow or deny" }, 400)
        }
        const permissionId = permissionMatch[1]
        const claim = await withCurrentGeneration(async (draft) => {
          const permission = draft.pending_permissions.find(
            (entry) => entry.request_id === permissionId,
          )
          if (!permission || !draft.active_request_id) return undefined
          const turn = draft.active_request_id
          draft.pending_permissions = draft.pending_permissions.filter(
            (entry) => entry.request_id !== permissionId,
          )
          draft.phase = "busy"
          await writeWorkerState(draft)
          return { permission, turn }
        })
        if (!claim) {
          return json({ error: "permission request is stale or unknown" }, 404)
        }
        try {
          await sendNotification({
            method: "notifications/claude/channel/permission",
            params: { request_id: permissionId, behavior },
          })
        } catch (error) {
          await withCurrentGeneration(async (draft) => {
            if (
              draft.active_request_id === claim.turn &&
              !draft.pending_permissions.some((entry) => entry.request_id === permissionId)
            ) {
              draft.pending_permissions.push(claim.permission)
              draft.phase = "waiting_permission"
              await writeWorkerState(draft)
            }
          }).catch(() => undefined)
          if (error instanceof NotificationTimeoutError) {
            setTimeout(() => void shutdown().finally(() => process.exit(1)), 0)
          }
          throw error
        }
        return json({ ok: true, request_id: permissionId, behavior })
      }

      return json({ error: "not found" }, 404)
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : String(error) }, 500)
    }
  },
})

await updateState((draft) => {
  draft.phase = draft.active_request_id ? "busy" : "idle"
  draft.channel_pid = process.pid
  draft.port = http?.port ?? 0
  draft.last_seen_at = new Date().toISOString()
  delete draft.error
})

heartbeat = setInterval(() => {
  void (async () => {
    try {
      await reconcileTerminalHook()
      await updateState((draft) => {
        draft.last_seen_at = new Date().toISOString()
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes("generation changed")) {
        await shutdown()
        process.exit(0)
      }
    }
  })()
}, 2_000)

let reconcilePromise: Promise<void> | undefined

async function inferPromptId(record: RequestRecord): Promise<string | undefined> {
  if (record.prompt_id) return record.prompt_id
  const candidates = (await readRecentEvents(workerId, undefined, 100)).filter(
    (event) =>
      Boolean(event.prompt_id) &&
      Date.parse(event.captured_at) >= Date.parse(record.created_at) &&
      (!event.session_id || event.session_id === state.session_id) &&
      event.prompt_id !== state.last_completed_prompt_id,
  )
  const replyTool = candidates
    .toReversed()
    .find(
      (event) =>
        event.hook_event_name === "PreToolUse" && event.tool_name === "mcp__openclaude__reply",
    )
  return replyTool?.prompt_id ?? candidates[0]?.prompt_id
}

async function reconcileTerminalHook(): Promise<void> {
  if (reconcilePromise) return reconcilePromise
  reconcilePromise = withCurrentGeneration(async (draft) => {
    const requestId = draft.active_request_id
    if (!requestId) return
    const record = await readRequest(workerId, requestId)
    if (!record) return
    const promptId = await inferPromptId(record)
    if (promptId && record.prompt_id !== promptId) {
      record.prompt_id = promptId
      await writeRequest(workerId, record)
    }
    const terminal = (await readRecentEvents(workerId, undefined, 100))
      .toReversed()
      .find(
        (event) =>
          (event.hook_event_name === "StopFailure" || event.hook_event_name === "Stop") &&
          Date.parse(event.captured_at) >= Date.parse(record.created_at) &&
          (!event.session_id || event.session_id === draft.session_id) &&
          Boolean(event.prompt_id) &&
          event.prompt_id === promptId &&
          event.prompt_id !== draft.last_completed_prompt_id,
      )
    if (!terminal) return

    if (terminal.hook_event_name === "StopFailure") {
      const reason = terminal.error ?? "unknown"
      const detail = terminal.error_details ? ` (${terminal.error_details})` : ""
      const text =
        reason === "rate_limit"
          ? "Claude Code hit its session rate limit before it could answer. See Claude usage status for the reset time."
          : `Claude Code could not complete the request: ${reason}${detail}`
      record.phase = "failed"
      record.error = reason
      record.replies.push({ kind: "error", text, created_at: new Date().toISOString() })
      await writeRequest(workerId, record)
      delete draft.active_request_id
      if (promptId) draft.last_completed_prompt_id = promptId
      draft.pending_permissions = []
      draft.phase = "error"
      draft.error = reason
      await writeWorkerState(draft)
      return
    }

    const terminalReply = record.replies.toReversed().find(isTerminalReply)
    if (terminalReply) {
      record.phase = terminalPhase[terminalReply.kind]
      if (terminalReply.kind === "error") record.error = terminalReply.text.slice(0, 4_000)
      else delete record.error
      await writeRequest(workerId, record)
      delete draft.active_request_id
      if (promptId) draft.last_completed_prompt_id = promptId
      draft.pending_permissions = []
      draft.phase = record.phase === "failed" ? "error" : "idle"
      if (record.error) draft.error = record.error
      else delete draft.error
      await writeWorkerState(draft)
      return
    }

    if (["completed", "needs_input", "failed"].includes(record.phase)) {
      delete draft.active_request_id
      if (promptId) draft.last_completed_prompt_id = promptId
      draft.pending_permissions = []
      draft.phase = record.phase === "failed" ? "error" : "idle"
      if (record.error) draft.error = record.error
      else delete draft.error
      await writeWorkerState(draft)
      return
    }

    if (terminal.message_delta) {
      record.phase = "completed"
      record.replies.push({
        kind: "final",
        text: terminal.message_delta,
        created_at: new Date().toISOString(),
        metadata: { fallback: "stop_hook" },
      })
      await writeRequest(workerId, record)
      delete draft.active_request_id
      if (promptId) draft.last_completed_prompt_id = promptId
      draft.pending_permissions = []
      draft.phase = "idle"
      delete draft.error
      await writeWorkerState(draft)
      return
    }

    record.phase = "failed"
    record.error = "missing_channel_reply"
    record.replies.push({
      kind: "error",
      text: "Claude Code stopped without sending a Channel reply. Attach to the worker to inspect the session, then send a new request.",
      created_at: new Date().toISOString(),
    })
    await writeRequest(workerId, record)
    delete draft.active_request_id
    if (promptId) draft.last_completed_prompt_id = promptId
    draft.pending_permissions = []
    draft.phase = "error"
    draft.error = "missing_channel_reply"
    await writeWorkerState(draft)
  })
  try {
    await reconcilePromise
  } finally {
    reconcilePromise = undefined
  }
}

await reconcileTerminalHook()

function shutdown(): Promise<void> {
  if (shutdownPromise) return shutdownPromise
  shutdownPromise = (async () => {
    if (heartbeat) clearInterval(heartbeat)
    http?.stop(true)
    await reconcileTerminalHook().catch(() => undefined)
    try {
      await withCurrentGeneration(async (draft) => {
        const requestId = draft.active_request_id
        if (requestId) {
          const record = await readRequest(workerId, requestId)
          if (record && !["completed", "needs_input", "failed"].includes(record.phase)) {
            record.phase = "failed"
            record.error = "channel_closed"
            record.replies.push({
              kind: "error",
              text: "The Claude Channel transport closed before this request completed.",
              created_at: new Date().toISOString(),
            })
            await writeRequest(workerId, record)
          }
          delete draft.active_request_id
        }
        draft.pending_permissions = []
        draft.phase = "offline"
        draft.last_seen_at = new Date().toISOString()
        delete draft.port
        delete draft.channel_pid
        await writeWorkerState(draft)
      })
    } catch {
      // A manager replacement/stop owns cleanup once it changes the generation.
    }
  })()
  return shutdownPromise
}

process.once("SIGTERM", () => void shutdown().finally(() => process.exit(0)))
process.once("SIGINT", () => void shutdown().finally(() => process.exit(0)))
