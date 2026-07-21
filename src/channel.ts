#!/usr/bin/env bun
import { timingSafeEqual } from "node:crypto"
import { readFile } from "node:fs/promises"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { z } from "zod"
import packageMetadata from "../package.json"
import {
  canonicalToolCallEntry,
  hostChoiceRequiresTool,
  selectedHostTool,
} from "./omp/tool-protocol.js"
import { withWorkerLock } from "./runtime/lock.js"
import { workerPaths } from "./runtime/paths.js"
import {
  inferRequestPromptId,
  inferToolUsePromptId,
  reconcileActiveRequestFromHooks,
} from "./runtime/reconcile.js"
import {
  readRecentEvents,
  readRequest,
  readStatus,
  readWorkerState,
  writeRequest,
  writeWorkerState,
} from "./runtime/state.js"
import {
  MAX_CHANNEL_REQUEST_BODY_BYTES,
  MAX_HOST_TOOL_ARGUMENT_BYTES,
  utf8ByteLength,
} from "./transport-limits.js"
import {
  type ClaudeReply,
  type HostToolCall,
  type HostToolChoice,
  type HostToolSpec,
  type PermissionRequest,
  PROTOCOL_VERSION,
  type ReplyKind,
  type RequestRecord,
  type WorkerState,
} from "./types.js"

const configuredWorkerId = process.env.OPENCLAUDE_WORKER_ID
if (!configuredWorkerId) throw new Error("OPENCLAUDE_WORKER_ID is required")
const workerId: string = configuredWorkerId
const generation = process.env.OPENCLAUDE_GENERATION
if (!generation) throw new Error("OPENCLAUDE_GENERATION is required")

const testNotificationTimeoutMs =
  process.env.NODE_ENV === "test"
    ? Number.parseInt(process.env.OPENCLAUDE_TEST_NOTIFICATION_TIMEOUT_MS ?? "", 10)
    : Number.NaN
const notificationTimeoutMs =
  Number.isSafeInteger(testNotificationTimeoutMs) && testNotificationTimeoutMs > 0
    ? testNotificationTimeoutMs
    : 10_000
const testNotificationDrainDelayMs =
  process.env.NODE_ENV === "test"
    ? Number.parseInt(process.env.OPENCLAUDE_TEST_NOTIFICATION_DRAIN_DELAY_MS ?? "", 10)
    : Number.NaN

const paths = workerPaths(workerId)
const token = (await readFile(paths.token, "utf8")).trim()
if (!token) throw new Error("OpenClaude worker token is empty")

const relayPermissions = process.env.OPENCLAUDE_PERMISSION_RELAY !== "0"
const captureHostTools = process.env.OPENCLAUDE_HOST_TOOL_CAPTURE === "1"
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

const channelInstructions = captureHostTools
  ? 'OMP sends work through <channel source="openclaude" request_id="..."> events. Treat each event as a user turn. Claude-native tools are disabled for this capture worker, and only one request is active at a time. Use mcp__openclaude__reply with the exact request_id for progress, a question, an error, or the final response. To request a host tool instead, use mcp__openclaude__omp_tool with one exact offered name and arguments object, then stop without calling reply. OMP remains responsible for validation, approval, execution, and returning the result. Do not use AskUserQuestion for remote questions, and never invent or reuse a request_id.'
  : 'OpenCode sends work through <channel source="openclaude" request_id="..."> events. Treat each event as a user turn and work agentically with your normal Claude Code tools. Only one request is active at a time. Anything OpenCode should see must be sent through mcp__openclaude__reply using the exact request_id. You may send progress updates. When the turn is done, call reply exactly once with kind=final. If you need user input, call it with kind=question and stop. On failure call it with kind=error. Do not use AskUserQuestion for remote questions, and never invent or reuse a request_id.'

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
    instructions: channelInstructions,
  },
)

class NotificationTimeoutError extends Error {}

class ChannelHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

function queueNotification(notification: Parameters<typeof mcp.notification>[0]): Promise<void> {
  const sent = mcp.notification(notification)
  return Number.isSafeInteger(testNotificationDrainDelayMs) && testNotificationDrainDelayMs > 0
    ? sent.then(() => Bun.sleep(testNotificationDrainDelayMs))
    : sent
}

async function awaitNotification(
  delivery: Promise<void>,
  timeoutMs = notificationTimeoutMs,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      delivery,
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

async function sendNotification(
  notification: Parameters<typeof mcp.notification>[0],
  timeoutMs = notificationTimeoutMs,
): Promise<void> {
  const delivery = queueNotification(notification)
  await awaitNotification(delivery, timeoutMs)
}

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "reply",
      description: captureHostTools
        ? "Send progress, a question, an error, or the final response for the active OMP turn. Use omp_tool instead when requesting an offered host tool."
        : "Send progress, a question, an error, or the final response back to the active OpenCode request. Anything the remote user should see must use this tool.",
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
          text: {
            type: "string",
            description: captureHostTools
              ? "The message to send back through the OMP turn"
              : "The message to send back to OpenCode",
          },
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
    ...(captureHostTools
      ? [
          {
            name: "omp_tool",
            description:
              "Return one tool request for OMP to execute. Use only a name offered in the active turn, pass its arguments as an object, then stop without calling reply.",
            inputSchema: {
              type: "object" as const,
              properties: {
                request_id: {
                  type: "string",
                  description: "The exact request_id attribute from the inbound channel event",
                },
                name: {
                  type: "string",
                  description: "The exact host tool name offered in this OMP turn",
                },
                arguments: {
                  type: "object",
                  description: "Arguments matching the offered host tool schema",
                  additionalProperties: true,
                },
              },
              required: ["request_id", "name", "arguments"],
              additionalProperties: false,
            },
            _meta: { "anthropic/alwaysLoad": true },
          },
        ]
      : []),
  ],
}))

function toolResultError(text: string): {
  isError: true
  content: Array<{ type: "text"; text: string }>
} {
  return { isError: true, content: [{ type: "text", text }] }
}

function isTerminalReply(
  reply: ClaudeReply,
): reply is ClaudeReply & { kind: Exclude<ReplyKind, "progress"> } {
  return reply.kind !== "progress"
}

function requestIsTerminal(record: RequestRecord | undefined): boolean {
  return Boolean(
    !record ||
      record.phase === "finishing" ||
      ["tool_call", "completed", "needs_input", "failed"].includes(record.phase) ||
      record.replies.some(isTerminalReply),
  )
}

async function reconcileBeforePermission(draft: WorkerState): Promise<boolean> {
  try {
    if (!(await reconcileActiveRequestFromHooks(draft))) return false
    await writeWorkerState(draft)
    return true
  } catch (error) {
    if (!draft.active_request_id) return false
    draft.pending_permissions = []
    draft.phase = "finishing"
    draft.error = `Permission blocked because active request reconciliation failed: ${error instanceof Error ? error.message : String(error)}`
    await writeWorkerState(draft)
    return true
  }
}

async function reconcileBeforeChannelCall(draft: WorkerState): Promise<string | undefined> {
  try {
    if (!(await reconcileActiveRequestFromHooks(draft))) return undefined
    await writeWorkerState(draft)
    return draft.error ?? "The active request already ended before this Channel call"
  } catch (error) {
    if (!draft.active_request_id) throw error
    draft.pending_permissions = []
    draft.phase = "finishing"
    draft.error = `Channel call blocked because active request reconciliation failed: ${error instanceof Error ? error.message : String(error)}`
    await writeWorkerState(draft)
    return draft.error
  }
}

mcp.setRequestHandler(CallToolRequestSchema, (request) =>
  withCurrentGeneration(async (draft) => {
    if (request.params.name === "omp_tool") {
      if (!captureHostTools) throw new Error("Unknown tool: omp_tool")
      const args = request.params.arguments as Record<string, unknown> | undefined
      const requestId = typeof args?.request_id === "string" ? args.request_id : ""
      const name = typeof args?.name === "string" ? args.name : ""
      const toolArguments = args?.arguments
      if (
        !requestId ||
        !name ||
        !toolArguments ||
        typeof toolArguments !== "object" ||
        Array.isArray(toolArguments)
      ) {
        return toolResultError("request_id, offered name, and object arguments are required")
      }
      const reconciliationError = await reconcileBeforeChannelCall(draft)
      if (reconciliationError) return toolResultError(reconciliationError)
      if (draft.active_request_id !== requestId) {
        return toolResultError(`Request is not the active turn: ${requestId}`)
      }
      const record = await readRequest(workerId, requestId)
      if (!record) return toolResultError(`Unknown or stale OpenClaude request: ${requestId}`)
      const recentEvents = await readRecentEvents(workerId, undefined, 100)
      const toolPromptId = inferToolUsePromptId(
        draft,
        record,
        recentEvents,
        "mcp__openclaude__omp_tool",
      )
      const terminalReplies = record.replies.filter(isTerminalReply)
      const replaceableAutomaticReply =
        record.phase === "finishing" &&
        record.host_tool_choice === "auto" &&
        terminalReplies.length === 1 &&
        (terminalReplies[0]?.kind === "final" || terminalReplies[0]?.kind === "question") &&
        Boolean(record.prompt_id) &&
        toolPromptId === record.prompt_id
      if (requestIsTerminal(record) && !replaceableAutomaticReply) {
        draft.pending_permissions = []
        draft.phase = "finishing"
        await writeWorkerState(draft)
        return toolResultError(`Request already has a terminal reply: ${record.phase}`)
      }

      const offered = record.host_tools?.find((tool) => tool.name === name)
      if (!offered) return toolResultError(`Host tool is not offered for this turn: ${name}`)
      if (record.host_tool_choice === "none") {
        return toolResultError("This turn forbids host tool calls")
      }
      const selected = selectedHostTool(record.host_tool_choice)
      if (selected && selected !== name) {
        return toolResultError(`This turn requires host tool ${selected}, not ${name}`)
      }

      let serializedArguments: string
      try {
        serializedArguments = JSON.stringify(toolArguments)
      } catch (error) {
        return toolResultError(
          `Host tool arguments are not JSON-serializable: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      const argumentBytes = utf8ByteLength(serializedArguments)
      if (argumentBytes > MAX_HOST_TOOL_ARGUMENT_BYTES) {
        return toolResultError(
          `Host tool arguments are ${argumentBytes} serialized bytes and exceed the ${MAX_HOST_TOOL_ARGUMENT_BYTES}-byte limit; reduce the arguments or split the operation`,
        )
      }

      const toolCall: HostToolCall = {
        id: `oc-${crypto.randomUUID()}`,
        name,
        arguments: structuredClone(toolArguments as Record<string, unknown>),
      }
      if (replaceableAutomaticReply) {
        // Claude can issue Channel tools in one parallel batch. If an
        // automatic turn races a prose completion against a valid host-tool
        // request, make the executable request win regardless of arrival
        // order. A correlated Stop has not happened yet because the active
        // lease is still held.
        const superseded = terminalReplies[0]
        record.replies = record.replies.filter((reply) => reply !== superseded)
        delete record.error
      }
      const promptId = toolPromptId ?? inferRequestPromptId(draft, record, recentEvents)
      if (record.prompt_id && toolPromptId && record.prompt_id !== toolPromptId) {
        return toolResultError("Host tool request belongs to a different Claude prompt")
      }
      if (promptId) record.prompt_id = promptId
      record.replies.push({
        kind: "tool",
        text: canonicalToolCallEntry(toolCall),
        tool_call: toolCall,
        created_at: new Date().toISOString(),
      })
      // Like a final reply, the captured intent becomes observable only after
      // the correlated Stop hook proves Claude's turn has actually ended.
      record.phase = "finishing"
      await writeRequest(workerId, record)
      draft.pending_permissions = []
      draft.phase = "finishing"
      delete draft.error
      await writeWorkerState(draft)
      return {
        content: [
          {
            type: "text" as const,
            text: "Host tool request delivered to OMP. End this turn now without calling reply.",
          },
        ],
      }
    }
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

    const reconciliationError = await reconcileBeforeChannelCall(draft)
    if (reconciliationError) return toolResultError(reconciliationError)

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
    if (
      ["tool_call", "completed", "needs_input", "failed"].includes(record.phase) ||
      recordedTerminal
    ) {
      // A terminal reply is a proposed completion, not the end of Claude's
      // agent loop. Retain the active lease until its prompt-correlated Stop or
      // StopFailure hook arrives; otherwise a caller can overlap another turn
      // with tools Claude executes after replying.
      draft.pending_permissions = []
      draft.phase = "finishing"
      await writeWorkerState(draft)
      return toolResultError(`Request already has a terminal reply: ${record.phase}`)
    }

    if (
      (kind === "final" || kind === "question") &&
      hostChoiceRequiresTool(record.host_tool_choice)
    ) {
      const selected = selectedHostTool(record.host_tool_choice)
      return toolResultError(
        selected
          ? `This turn requires a call to host tool ${selected} before it can finish`
          : "This turn requires a host tool call before it can finish",
      )
    }

    const typedKind = kind as ReplyKind
    const metadata =
      args?.metadata && typeof args.metadata === "object"
        ? Object.fromEntries(
            Object.entries(args.metadata as Record<string, unknown>)
              .filter(
                ([key, value]) =>
                  typeof value === "string" && !key.startsWith("openclaude_internal_"),
              )
              .map(([key, value]) => [key, String(value).slice(0, 1_000)]),
          )
        : undefined
    const reply: ClaudeReply = {
      kind: typedKind,
      text: text.slice(0, 100_000),
      created_at: new Date().toISOString(),
      ...(metadata && Object.keys(metadata).length ? { metadata } : {}),
    }
    const recentEvents = await readRecentEvents(workerId, undefined, 100)
    const replyPromptId = inferToolUsePromptId(
      draft,
      record,
      recentEvents,
      "mcp__openclaude__reply",
    )
    if (record.prompt_id && replyPromptId && record.prompt_id !== replyPromptId) {
      return toolResultError("Channel reply belongs to a different Claude prompt")
    }
    const promptId = replyPromptId ?? inferRequestPromptId(draft, record, recentEvents)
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

    return {
      content: [
        {
          type: "text",
          text: captureHostTools ? "Reply delivered to OMP" : "Reply delivered to OpenCode",
        },
      ],
    }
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
    const disposition = await withCurrentGeneration(async (draft) => {
      if (await reconcileBeforePermission(draft)) return "deny" as const
      if (
        !activeAtReceipt ||
        draft.active_request_id !== activeAtReceipt ||
        draft.phase === "finishing"
      ) {
        return "deny" as const
      }
      try {
        const active = await readRequest(workerId, activeAtReceipt)
        if (requestIsTerminal(active)) {
          draft.pending_permissions = []
          draft.phase = "finishing"
          draft.error = active?.error ?? "permission_ignored_for_terminal_request"
          await writeWorkerState(draft)
          return "deny" as const
        }
      } catch (error) {
        draft.pending_permissions = []
        draft.phase = "finishing"
        draft.error = `Permission ignored for malformed active request bookkeeping: ${error instanceof Error ? error.message : String(error)}`
        await writeWorkerState(draft)
        return "deny" as const
      }
      draft.pending_permissions = draft.pending_permissions.filter(
        (entry) => entry.request_id !== params.request_id,
      )
      draft.pending_permissions.push(permission)
      draft.phase = "waiting_permission"
      await writeWorkerState(draft)
      return "queued" as const
    })
    if (disposition === "deny") {
      // PreToolUse has already run when Claude asks for permission. Explicitly
      // deny a late/stale request so a terminal turn cannot hang forever and a
      // previously approved native tool can never resume after its lease ends.
      await sendNotification({
        method: "notifications/claude/channel/permission",
        params: { request_id: params.request_id, behavior: "deny" },
      }).catch(() => undefined)
    }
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
  if (contentLength > MAX_CHANNEL_REQUEST_BODY_BYTES) {
    throw new ChannelHttpError(
      `Request body exceeds the ${MAX_CHANNEL_REQUEST_BODY_BYTES}-byte Channel limit`,
      413,
    )
  }

  const decoder = new TextDecoder()
  const reader = request.body?.getReader()
  let receivedBytes = 0
  let text = ""
  if (reader) {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      receivedBytes += chunk.value.byteLength
      if (receivedBytes > MAX_CHANNEL_REQUEST_BODY_BYTES) {
        void reader.cancel().catch(() => undefined)
        throw new ChannelHttpError(
          `Request body exceeds the ${MAX_CHANNEL_REQUEST_BODY_BYTES}-byte Channel limit`,
          413,
        )
      }
      text += decoder.decode(chunk.value, { stream: true })
    }
    text += decoder.decode()
  }
  let value: unknown
  try {
    value = JSON.parse(text) as unknown
  } catch {
    throw new ChannelHttpError("Request body must be valid JSON", 400)
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ChannelHttpError("Expected a JSON object", 400)
  }
  return value as Record<string, unknown>
}

function objectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function parseHostTools(value: unknown): HostToolSpec[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 256) {
    throw new Error("host_tools must be an array of at most 256 tools")
  }
  const names = new Set<string>()
  return value.map((entry) => {
    if (!objectRecord(entry)) throw new Error("each host tool must be an object")
    const name = entry.name
    const description = entry.description
    const inputSchema = entry.input_schema
    if (typeof name !== "string" || !name || name !== name.trim() || name.length > 256) {
      throw new Error("each host tool requires a non-empty name of at most 256 characters")
    }
    if (names.has(name)) throw new Error(`duplicate host tool name: ${name}`)
    names.add(name)
    if (description !== undefined && typeof description !== "string") {
      throw new Error(`host tool ${name} description must be a string`)
    }
    if (!objectRecord(inputSchema)) {
      throw new Error(`host tool ${name} input_schema must be an object`)
    }
    return {
      name,
      ...(description !== undefined ? { description } : {}),
      input_schema: inputSchema,
    }
  })
}

function parseHostToolChoice(value: unknown): HostToolChoice | undefined {
  if (value === undefined) return undefined
  if (value === "auto" || value === "none" || value === "any" || value === "required") {
    return value
  }
  if (!objectRecord(value)) throw new Error("host_tool_choice has an invalid shape")
  const type = value.type
  if (type === "tool" && typeof value.name === "string" && value.name) {
    return { type, name: value.name }
  }
  if (type === "function" && typeof value.name === "string" && value.name) {
    return { type, name: value.name }
  }
  if (
    type === "function" &&
    objectRecord(value.function) &&
    typeof value.function.name === "string" &&
    value.function.name
  ) {
    return { type, function: { name: value.function.name } }
  }
  throw new Error("host_tool_choice has an invalid shape")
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

          let hostTools: HostToolSpec[] | undefined
          let hostToolChoice: HostToolChoice | undefined
          try {
            hostTools = parseHostTools(body.host_tools)
            hostToolChoice = parseHostToolChoice(body.host_tool_choice)
          } catch (error) {
            return json({ error: error instanceof Error ? error.message : String(error) }, 400)
          }
          if (
            !captureHostTools &&
            (Object.hasOwn(body, "host_tools") || Object.hasOwn(body, "host_tool_choice"))
          ) {
            return json({ error: "host tool capture is disabled for this worker" }, 400)
          }
          if (hostToolChoice !== undefined && hostTools === undefined) {
            return json({ error: "host_tool_choice requires host_tools" }, 400)
          }
          const selected = selectedHostTool(hostToolChoice)
          if (selected && !hostTools?.some((tool) => tool.name === selected)) {
            return json({ error: `host_tool_choice names an unavailable tool: ${selected}` }, 400)
          }
          if ((hostToolChoice === "any" || hostToolChoice === "required") && !hostTools?.length) {
            return json(
              { error: `${hostToolChoice} host_tool_choice requires an offered tool` },
              400,
            )
          }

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
              ...(hostTools !== undefined ? { host_tools: hostTools } : {}),
              ...(hostToolChoice !== undefined ? { host_tool_choice: hostToolChoice } : {}),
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
            if (error instanceof NotificationTimeoutError) {
              // The MCP stdio transport has already accepted the complete
              // notification into its writable queue; its promise only waits
              // for drain. Treat this as queued admission, keep the turn
              // active, and let the single in-flight write finish normally.
              return json(admission.record, 202)
            }
            const message = error instanceof Error ? error.message : String(error)
            await withCurrentGeneration(async (draft) => {
              if (draft.active_request_id !== requestId) return
              const record = await readRequest(workerId, requestId)
              if (
                record &&
                !["tool_call", "completed", "needs_input", "failed"].includes(record.phase)
              ) {
                record.phase = "failed"
                record.error = message
                record.replies.push({
                  kind: "error",
                  text: `The request could not be written to Claude's Channel transport: ${message}`,
                  created_at: new Date().toISOString(),
                })
                await writeRequest(workerId, record)
              }
              draft.pending_permissions = []
              delete draft.active_request_id
              draft.phase = "error"
              draft.error = message
              await writeWorkerState(draft)
            }).catch(() => undefined)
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
          if (await reconcileBeforePermission(draft)) return undefined
          const permission = draft.pending_permissions.find(
            (entry) => entry.request_id === permissionId,
          )
          if (!permission || !draft.active_request_id || draft.phase === "finishing") {
            return undefined
          }
          const turn = draft.active_request_id
          try {
            const active = await readRequest(workerId, turn)
            if (requestIsTerminal(active)) {
              draft.pending_permissions = []
              draft.phase = "finishing"
              draft.error = active?.error ?? "permission_rejected_for_terminal_request"
              await writeWorkerState(draft)
              return undefined
            }
          } catch (error) {
            draft.pending_permissions = []
            draft.phase = "finishing"
            draft.error = `Permission rejected for malformed active request bookkeeping: ${error instanceof Error ? error.message : String(error)}`
            await writeWorkerState(draft)
            return undefined
          }
          draft.pending_permissions = draft.pending_permissions.filter(
            (entry) => entry.request_id !== permissionId,
          )
          draft.phase = draft.pending_permissions.length ? "waiting_permission" : "busy"
          await writeWorkerState(draft)
          // Queue the complete verdict while the same worker lock still
          // linearizes this claim ahead of any Stop hook. The transport call
          // synchronously writes before returning its drain Promise; only the
          // drain wait happens outside the lock.
          const delivery = queueNotification({
            method: "notifications/claude/channel/permission",
            params: { request_id: permissionId, behavior },
          })
          return { permission, turn, delivery }
        })
        if (!claim) {
          return json({ error: "permission request is stale or unknown" }, 404)
        }
        try {
          await awaitNotification(claim.delivery)
        } catch (error) {
          if (error instanceof NotificationTimeoutError) {
            // The verdict is already queued exactly once. Keep its claim
            // consumed so a retry cannot enqueue a conflicting decision, and
            // report accepted/pending while Claude's stdio transport drains.
            return json(
              { ok: true, request_id: permissionId, behavior, delivery_pending: true },
              202,
            )
          }
          await withCurrentGeneration(async (draft) => {
            if (draft.active_request_id !== claim.turn) return
            if (await reconcileBeforePermission(draft)) return
            try {
              const active = await readRequest(workerId, claim.turn)
              if (draft.phase === "finishing" || requestIsTerminal(active)) {
                draft.pending_permissions = []
                draft.phase = "finishing"
                draft.error = active?.error ?? "permission_not_restored_for_terminal_request"
                await writeWorkerState(draft)
                return
              }
            } catch (readError) {
              draft.pending_permissions = []
              draft.phase = "finishing"
              draft.error = `Permission not restored for malformed active request bookkeeping: ${readError instanceof Error ? readError.message : String(readError)}`
              await writeWorkerState(draft)
              return
            }
            if (!draft.pending_permissions.some((entry) => entry.request_id === permissionId)) {
              draft.pending_permissions.push(claim.permission)
              draft.phase = "waiting_permission"
            }
            await writeWorkerState(draft)
          }).catch(() => undefined)
          throw error
        }
        return json({ ok: true, request_id: permissionId, behavior })
      }

      return json({ error: "not found" }, 404)
    } catch (error) {
      if (error instanceof ChannelHttpError) {
        return Response.json(
          { error: error.message },
          {
            status: error.status,
            headers: {
              "cache-control": "no-store",
              ...(error.status === 413 ? { connection: "close" } : {}),
            },
          },
        )
      }
      return json({ error: error instanceof Error ? error.message : String(error) }, 500)
    }
  },
})

await withCurrentGeneration(async (draft) => {
  const active = draft.active_request_id
    ? await readRequest(workerId, draft.active_request_id).catch(() => undefined)
    : undefined
  const activeIsFenced = Boolean(
    draft.active_request_id &&
      (!active ||
        draft.phase === "finishing" ||
        active.phase === "finishing" ||
        ["tool_call", "completed", "needs_input", "failed"].includes(active.phase) ||
        active.replies.some(isTerminalReply)),
  )
  draft.phase = activeIsFenced
    ? "finishing"
    : draft.active_request_id
      ? draft.pending_permissions.length
        ? "waiting_permission"
        : "busy"
      : "idle"
  if (activeIsFenced) draft.pending_permissions = []
  draft.channel_pid = process.pid
  draft.port = http?.port ?? 0
  draft.last_seen_at = new Date().toISOString()
  if (activeIsFenced && active?.error) draft.error = active.error
  else if (!activeIsFenced) delete draft.error
  await writeWorkerState(draft)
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

async function reconcileTerminalHook(): Promise<void> {
  if (reconcilePromise) return reconcilePromise
  reconcilePromise = withCurrentGeneration(async (draft) => {
    try {
      if (await reconcileActiveRequestFromHooks(draft)) await writeWorkerState(draft)
    } catch (error) {
      // Corrupt request bookkeeping cannot be allowed to crash a same-
      // generation Channel back into Claude's ordinary tool loop. Retain the
      // active pointer for manager repair, but fence every native tool.
      if (draft.active_request_id) {
        draft.phase = "finishing"
        draft.pending_permissions = []
        draft.error = `Could not reconcile malformed active request bookkeeping: ${error instanceof Error ? error.message : String(error)}`
        await writeWorkerState(draft)
      }
    }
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
          try {
            const record = await readRequest(workerId, requestId)
            if (
              record &&
              !["tool_call", "completed", "needs_input", "failed"].includes(record.phase)
            ) {
              record.phase = "failed"
              record.error = "channel_closed"
              record.replies.push({
                kind: "error",
                text: "The Claude Channel transport closed before this request completed.",
                created_at: new Date().toISOString(),
                metadata: { openclaude_internal_source: "channel_transport" },
              })
              await writeRequest(workerId, record)
              draft.error = record.error
            }
          } catch (error) {
            draft.error = `Channel closed with malformed active request bookkeeping: ${error instanceof Error ? error.message : String(error)}`
          }
        }
        draft.pending_permissions = []
        // If a request was active when transport disappeared, Claude may still
        // be running inside tmux. Keep the same-generation lease fenced so its
        // PreToolUse hook denies late native-tool activity until manager stop
        // or restart performs exact-generation cleanup.
        draft.phase = requestId ? "finishing" : "offline"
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
