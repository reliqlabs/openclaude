import { randomUUID, timingSafeEqual } from "node:crypto"
import {
  type AdmittedTurn,
  type Completion,
  type CompletionLease,
  createPickerSession,
  defaultPickerRuntime,
  digest,
  mappedError,
  PICKER_MODELS,
  type PickerCoreOptions,
  PickerError,
  type PickerModel,
  type PickerRuntime,
  pickerRequestId,
  pickerWorkerId,
} from "../picker/core.js"
import type { RequestRecord } from "../types.js"

export const PICKER_PROVIDER_ID = "openclaude"

export {
  PICKER_MODELS,
  PickerError,
  type PickerModel,
  type PickerRuntime,
  pickerRequestId,
  pickerWorkerId,
} from "../picker/core.js"

const SUPPORTED_PICKER_AGENT = "build"

export interface PickerBrokerOptions extends PickerCoreOptions {
  providerId?: string
  models?: readonly PickerModel[]
  runtime?: PickerRuntime
}

export interface PickerBroker {
  baseUrl: string
  token: string
  providerId: string
  models: readonly PickerModel[]
  close(): Promise<void>
}

interface OpenAIMessage {
  role?: unknown
  content?: unknown
}

interface OpenAIChatRequest {
  model?: unknown
  messages?: unknown
  stream?: unknown
  n?: unknown
  modalities?: unknown
}

interface PickerTurn {
  latest: string
  bootstrap: string
}

type TranscriptRole = "system" | "developer" | "user" | "assistant"

function textContent(content: unknown): { text: string; unsupported: string[] } {
  if (typeof content === "string") return { text: content, unsupported: [] }
  if (!Array.isArray(content)) return { text: "", unsupported: [] }
  const text: string[] = []
  const unsupported: string[] = []
  for (const part of content) {
    if (!part || typeof part !== "object") continue
    const item = part as Record<string, unknown>
    const type = typeof item.type === "string" ? item.type : "unknown"
    if (type === "text" && typeof item.text === "string") text.push(item.text)
    else if (type !== "text") unsupported.push(type)
  }
  return { text: text.join("\n"), unsupported }
}

function messageText(message: OpenAIMessage): { text: string; unsupported: string[] } {
  return textContent(message.content)
}

function transcriptRole(role: unknown): TranscriptRole | undefined {
  return role === "system" || role === "developer" || role === "user" || role === "assistant"
    ? role
    : undefined
}

function transcriptLabel(role: TranscriptRole): string {
  if (role === "system") return "OpenCode system instruction"
  if (role === "developer") return "OpenCode developer instruction"
  return role === "user" ? "User" : "Assistant"
}

export function extractPickerTurn(messages: unknown): PickerTurn {
  if (!Array.isArray(messages) || !messages.length) {
    throw new PickerError("messages must be a non-empty array", 400, "invalid_messages")
  }
  const parsed = messages.filter((message): message is OpenAIMessage =>
    Boolean(message && typeof message === "object"),
  )
  if (!parsed.length) {
    throw new PickerError("messages must contain objects", 400, "invalid_messages")
  }

  const last = parsed.at(-1)
  if (last?.role !== "user") {
    throw new PickerError(
      "the newest OpenCode message must be a user turn",
      400,
      "missing_user_turn",
    )
  }

  const trailing: string[] = []
  for (let index = parsed.length - 1; index >= 0; index--) {
    const message = parsed[index]
    if (message?.role !== "user") break
    const content = messageText(message)
    if (content.unsupported.length) {
      throw new PickerError(
        `picker mode currently supports text turns only (found ${content.unsupported.join(", ")})`,
        400,
        "unsupported_content",
      )
    }
    trailing.unshift(content.text)
  }
  const latest = trailing.join("\n\n").trim()
  if (!latest) throw new PickerError("the newest user turn is empty", 400, "empty_prompt")
  if (latest.length > 500_000) {
    throw new PickerError("the newest user turn exceeds 500 KB", 413, "prompt_too_large")
  }

  const transcript: string[] = []
  for (const message of parsed) {
    const role = transcriptRole(message.role)
    if (!role) continue
    const content = messageText(message)
    const text = content.text.trim()
    if (text) transcript.push(`${transcriptLabel(role)}: ${text}`)
  }
  const prior = transcript.join("\n\n")
  const bootstrap =
    transcript.length <= trailing.length
      ? latest
      : [
          "You are taking over an existing OpenCode conversation. Use this transcript as context, then answer the final user turn. Do not repeat the transcript.",
          "",
          prior.length <= 450_000
            ? prior
            : `Earlier transcript omitted because it was too large.\n\nUser: ${latest}`,
        ].join("\n")
  return { latest, bootstrap }
}

function canonicalTranscript(messages: unknown, omitTrailingUsers = false): string {
  if (!Array.isArray(messages)) return ""
  const parsed = messages.filter((message): message is OpenAIMessage =>
    Boolean(message && typeof message === "object"),
  )
  let end = parsed.length
  if (omitTrailingUsers) {
    while (end > 0 && parsed[end - 1]?.role === "user") end--
  }
  const transcript: string[] = []
  for (const message of parsed.slice(0, end)) {
    const role = transcriptRole(message.role)
    if (!role) continue
    const text = messageText(message).text.trim()
    if (text) transcript.push(`${transcriptLabel(role)}: ${text}`)
  }
  return transcript.join("\n\n")
}

function modelId(value: unknown, providerId: string, models: readonly PickerModel[]): PickerModel {
  if (typeof value !== "string" || !value.trim()) {
    throw new PickerError("model is required", 400, "missing_model")
  }
  const raw = value.trim()
  const candidate = raw.startsWith(`${providerId}/`) ? raw.slice(providerId.length + 1) : raw
  if (!models.includes(candidate as PickerModel)) {
    throw new PickerError(`unsupported OpenClaude model: ${raw}`, 404, "unknown_model")
  }
  return candidate as PickerModel
}

function requiredHeader(request: Request, name: string, maxLength = 512): string {
  const value = request.headers.get(name)?.trim() ?? ""
  if (!value || value.length > maxLength) {
    throw new PickerError(
      `${name} is required and must be at most ${maxLength} characters`,
      400,
      "invalid_session",
    )
  }
  return value
}

function pickerLane(request: Request): string {
  const lane = request.headers.get("x-openclaude-agent")?.trim() || SUPPORTED_PICKER_AGENT
  if (lane.length > 128) {
    throw new PickerError("x-openclaude-agent must be at most 128 characters", 400, "invalid_agent")
  }
  if (lane.toLowerCase() !== SUPPORTED_PICKER_AGENT) {
    throw new PickerError(
      `OpenClaude picker mode supports only OpenCode's build agent because Claude runs with bypass permissions in the active checkout. Agent ${lane} may carry read-only or custom tool restrictions that cannot be enforced inside Claude Code. Use a non-OpenClaude model for that agent.`,
      409,
      "unsupported_agent",
    )
  }
  return lane
}

function authorized(request: Request, token: string): boolean {
  const candidate = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? ""
  const expectedBuffer = Buffer.from(token)
  const candidateBuffer = Buffer.from(candidate)
  return (
    expectedBuffer.length === candidateBuffer.length &&
    expectedBuffer.length > 0 &&
    timingSafeEqual(expectedBuffer, candidateBuffer)
  )
}

function openAIError(error: PickerError): Response {
  return Response.json(
    {
      error: {
        message: error.message,
        type: "openclaude_error",
        param: null,
        code: error.code,
      },
    },
    {
      status: error.status,
      headers: { "cache-control": "no-store" },
    },
  )
}

async function parseBody(request: Request): Promise<OpenAIChatRequest> {
  const length = Number(request.headers.get("content-length") ?? "0")
  if (length > 8_388_608) throw new PickerError("request body exceeds 8 MB", 413, "body_too_large")
  let body: unknown
  try {
    const text = await request.text()
    if (text.length > 8_388_608) {
      throw new PickerError("request body exceeds 8 MB", 413, "body_too_large")
    }
    body = JSON.parse(text)
  } catch (error) {
    if (error instanceof PickerError) throw error
    throw new PickerError("request body must be valid JSON", 400, "invalid_json")
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new PickerError("request body must be a JSON object", 400, "invalid_body")
  }
  return body as OpenAIChatRequest
}

function turnInput(
  request: Request,
  body: OpenAIChatRequest,
  options: PickerBrokerOptions,
  providerId: string,
  models: readonly PickerModel[],
) {
  // Resolve model/session/agent first so their errors take precedence over the
  // n/modalities checks, preserving the status/code a client saw before the
  // admission-key computation moved into this function.
  const model = modelId(body.model, providerId, models)
  const sessionId = requiredHeader(request, "x-openclaude-session-id")
  const lane = pickerLane(request)
  if (body.n !== undefined && body.n !== 1) {
    throw new PickerError("picker mode supports exactly one completion", 400, "unsupported_n")
  }
  if (Array.isArray(body.modalities) && body.modalities.some((modality) => modality !== "text")) {
    throw new PickerError(
      "picker mode currently supports text output only",
      400,
      "unsupported_modality",
    )
  }
  const turn = extractPickerTurn(body.messages)
  const fallbackKey = digest(JSON.stringify(body.messages), 48)
  const messageKey = request.headers.get("x-openclaude-message-id")?.trim() || fallbackKey
  if (messageKey.length > 512) {
    throw new PickerError(
      "x-openclaude-message-id must be at most 512 characters",
      400,
      "invalid_message",
    )
  }
  const transcript = canonicalTranscript(body.messages)
  const prefixHash = digest(canonicalTranscript(body.messages, true), 64)
  return {
    workerId: pickerWorkerId(options.directory, sessionId, model, lane),
    requestId: pickerRequestId(sessionId, model, messageKey, turn.latest, lane, prefixHash),
    model,
    owner: {
      kind: "opencode_picker" as const,
      provider_id: providerId,
      session_id: sessionId,
      agent: lane,
      model,
    },
    latest: turn.latest,
    bootstrap: turn.bootstrap,
    transcript,
    prefixHash,
    signal: request.signal,
  }
}

function createdAt(record: RequestRecord): number {
  const parsed = Date.parse(record.created_at)
  return Number.isFinite(parsed) ? Math.floor(parsed / 1_000) : Math.floor(Date.now() / 1_000)
}

function completionResponse(turn: AdmittedTurn, completion: Completion): Response {
  return Response.json(
    {
      id: `chatcmpl-${turn.requestId}`,
      object: "chat.completion",
      created: createdAt(completion.record),
      model: turn.model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: completion.text },
          finish_reason: "stop",
        },
      ],
      ...(completion.usage ? { usage: completion.usage } : {}),
    },
    { headers: { "cache-control": "no-store" } },
  )
}

function sseFrame(value: unknown): Uint8Array {
  return new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`)
}

function streamingResponse(
  turn: AdmittedTurn,
  lease: CompletionLease,
  requestSignal: AbortSignal,
): Response {
  let open = true
  let heartbeat: ReturnType<typeof setInterval> | undefined
  const onAbort = () => {
    open = false
    if (heartbeat) clearInterval(heartbeat)
    heartbeat = undefined
    lease.detach(true, requestSignal.reason)
  }
  requestSignal.addEventListener("abort", onAbort, { once: true })
  if (requestSignal.aborted) onAbort()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enqueue = (value: unknown) => {
        if (!open) return
        try {
          controller.enqueue(sseFrame(value))
        } catch {
          open = false
        }
      }
      enqueue({
        id: `chatcmpl-${turn.requestId}`,
        object: "chat.completion.chunk",
        created: createdAt(turn.record),
        model: turn.model,
        choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
      })
      if (open) {
        heartbeat = setInterval(() => {
          enqueue({
            id: `chatcmpl-${turn.requestId}`,
            object: "chat.completion.chunk",
            created: createdAt(turn.record),
            model: turn.model,
            choices: [{ index: 0, delta: {}, finish_reason: null }],
          })
        }, 10_000)
      }

      void lease.result
        .then((completion) => {
          enqueue({
            id: `chatcmpl-${turn.requestId}`,
            object: "chat.completion.chunk",
            created: createdAt(completion.record),
            model: turn.model,
            choices: [{ index: 0, delta: { content: completion.text }, finish_reason: null }],
          })
          enqueue({
            id: `chatcmpl-${turn.requestId}`,
            object: "chat.completion.chunk",
            created: createdAt(completion.record),
            model: turn.model,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            ...(completion.usage ? { usage: completion.usage } : {}),
          })
          if (open) controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
        })
        .catch((error) => {
          const mapped = mappedError(error)
          enqueue({
            error: {
              message: mapped.message,
              type: "openclaude_error",
              param: null,
              code: mapped.code,
            },
          })
          if (open) controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
        })
        .finally(() => {
          if (heartbeat) clearInterval(heartbeat)
          heartbeat = undefined
          requestSignal.removeEventListener("abort", onAbort)
          lease.detach(false)
          if (open) controller.close()
          open = false
        })
    },
    cancel(reason) {
      open = false
      if (heartbeat) clearInterval(heartbeat)
      heartbeat = undefined
      lease.detach(true, reason)
      requestSignal.removeEventListener("abort", onAbort)
    },
  })
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  })
}

export function pickerProviderConfig(
  broker: Pick<PickerBroker, "baseUrl" | "providerId" | "models">,
): Record<string, unknown> {
  return {
    npm: "@ai-sdk/openai-compatible",
    name: "OpenClaude (Claude Code)",
    options: {
      baseURL: `${broker.baseUrl}/v1`,
      timeout: false,
    },
    models: Object.fromEntries(
      broker.models.map((id) => [
        id,
        {
          name: PICKER_MODELS[id],
          tool_call: false,
          reasoning: false,
          attachment: false,
          temperature: false,
          // Claude Code model aliases may resolve to different concrete models
          // and entitlements. Advertise the conservative generally available
          // window; Claude itself remains authoritative for the live session.
          limit: { context: 200_000, output: 64_000 },
        },
      ]),
    ),
  }
}

export function createPickerBroker(options: PickerBrokerOptions): PickerBroker {
  const providerId = options.providerId ?? PICKER_PROVIDER_ID
  const models: PickerModel[] = options.models?.length
    ? [...new Set(options.models)]
    : ["sonnet", "opus", "fable"]
  const session = createPickerSession(options, options.runtime ?? defaultPickerRuntime)
  const token = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "")
  let closing: Promise<void> | undefined

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 255,
    async fetch(request) {
      if (!authorized(request, token)) {
        return openAIError(new PickerError("unauthorized", 401, "unauthorized"))
      }
      if (session.closed) {
        return openAIError(
          new PickerError("OpenClaude picker broker is shutting down", 503, "broker_closed"),
        )
      }
      const url = new URL(request.url)
      if (request.method === "GET" && url.pathname === "/v1/health") {
        return Response.json(
          { ok: true, provider: providerId, models },
          { headers: { "cache-control": "no-store" } },
        )
      }
      if (request.method === "GET" && url.pathname === "/v1/models") {
        return Response.json({
          object: "list",
          data: models.map((id) => ({ id, object: "model", owned_by: "openclaude" })),
        })
      }
      if (request.method !== "POST" || url.pathname !== "/v1/chat/completions") {
        return openAIError(new PickerError("not found", 404, "not_found"))
      }

      try {
        const body = await parseBody(request)
        const turn = await session.admit(turnInput(request, body, options, providerId, models))
        const lease = session.acquire(turn)
        if (body.stream === true) {
          return streamingResponse(turn, lease, request.signal)
        }
        const onAbort = () => lease.detach(true, request.signal.reason)
        request.signal.addEventListener("abort", onAbort, { once: true })
        if (request.signal.aborted) onAbort()
        try {
          const completion = await lease.result
          return completionResponse(turn, completion)
        } finally {
          request.signal.removeEventListener("abort", onAbort)
          lease.detach(false)
        }
      } catch (error) {
        return openAIError(mappedError(error))
      }
    },
  })

  return {
    baseUrl: `http://127.0.0.1:${server.port}`,
    token,
    providerId,
    models,
    close() {
      if (closing) return closing
      // Flip the shutdown fence before awaiting server.stop: session.close()
      // sets `closed` synchronously, so an admission still in flight during the
      // stop window is fenced (ownWorker rejects) instead of delivering one
      // more prompt to a Claude worker after shutdown began.
      const operation = (async () => {
        const sessionClosing = session.close()
        await server.stop(true)
        await sessionClosing
      })()
      closing = operation
      void operation.catch(() => {
        if (closing === operation) closing = undefined
      })
      return operation
    },
  }
}
