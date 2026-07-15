import { createHash, randomUUID, timingSafeEqual } from "node:crypto"
import {
  getRequest,
  OpenClaudeHttpError,
  sendMessage,
  waitForRequest,
  workerSnapshot,
} from "../client.js"
import { startWorker, stopWorker } from "../manager.js"
import { writePickerCursor } from "../runtime/state.js"
import type {
  PickerCursor,
  RequestRecord,
  StartWorkerOptions,
  WorkerSnapshot,
  WorktreeMode,
} from "../types.js"

export const PICKER_PROVIDER_ID = "openclaude"

export const PICKER_MODELS = {
  sonnet: "Claude Code Sonnet",
  opus: "Claude Code Opus",
  fable: "Claude Code Fable",
} as const

export type PickerModel = keyof typeof PICKER_MODELS

export interface PickerRuntime {
  workerSnapshot(id: string, home?: string): Promise<WorkerSnapshot | undefined>
  startWorker(options: StartWorkerOptions): Promise<WorkerSnapshot>
  sendMessage(
    workerId: string,
    text: string,
    options?: {
      requestId?: string
      home?: string
      signal?: AbortSignal
      expectedGeneration?: string
    },
  ): Promise<RequestRecord>
  getRequest(
    workerId: string,
    requestId: string,
    options?: { home?: string; signal?: AbortSignal; expectedGeneration?: string },
  ): Promise<RequestRecord>
  waitForRequest(
    workerId: string,
    requestId: string,
    options?: {
      timeoutMs?: number
      pollMs?: number
      home?: string
      signal?: AbortSignal
      onProgress?: (record: RequestRecord) => void
      onBeforePoll?: () => void | Promise<void>
      onPoll?: (record: RequestRecord) => void | Promise<void>
      expectedGeneration?: string
    },
  ): Promise<RequestRecord>
  writePickerCursor(
    id: string,
    generation: string,
    cursor: PickerCursor,
    expected: PickerCursor | null,
    home?: string,
  ): Promise<boolean>
  stopWorker(
    id: string,
    home?: string,
    expectedGeneration?: string,
  ): Promise<WorkerSnapshot | undefined>
}

const defaultRuntime: PickerRuntime = {
  workerSnapshot,
  startWorker,
  sendMessage,
  getRequest,
  waitForRequest,
  writePickerCursor,
  stopWorker,
}

const SUPPORTED_PICKER_AGENT = "build"

export interface PickerBrokerOptions {
  directory: string
  worktreeMode: WorktreeMode
  permissionMode: "bypass"
  acceptDevelopmentChannelRisk: true
  waitSeconds: number
  providerId?: string
  models?: readonly PickerModel[]
  home?: string
  runtime?: PickerRuntime
  cancelGraceMs?: number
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

interface AdmittedTurn {
  workerId: string
  requestId: string
  model: PickerModel
  record: RequestRecord
  generation: string
  transcript: string
  prefixHash: string
  expectedCursor: PickerCursor | null
  cursorAction: "commit" | "preserve" | "reset"
}

type ResettableTurn = Pick<
  AdmittedTurn,
  "workerId" | "requestId" | "generation" | "prefixHash" | "expectedCursor"
>

interface Completion {
  record: RequestRecord
  text: string
  usage?: OpenAIUsage
}

interface CompletionLease {
  result: Promise<Completion>
  detach(cancelled?: boolean, reason?: unknown): void
}

interface CompletionEntry {
  controller: AbortController
  result: Promise<Completion>
  observers: number
  settled: boolean
  cancelTimer: ReturnType<typeof setTimeout> | undefined
}

interface CompletionPool {
  acquire(turn: AdmittedTurn): CompletionLease
  close(): Promise<void>
}

interface AdmissionPool {
  run<T>(key: string, task: () => Promise<T>): Promise<T>
}

interface OpenAIUsage {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
}

export class PickerError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message)
  }
}

function digest(value: string, length = 32): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length)
}

function slug(value: string, fallback: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 20) || fallback
  )
}

export function pickerWorkerId(
  directory: string,
  sessionId: string,
  model: string,
  lane = "primary",
): string {
  const modelSlug = slug(model, "model")
  const laneSlug = slug(lane, "primary").slice(0, 12)
  return `picker-${modelSlug}-${laneSlug}-${digest(`${directory}\0${sessionId}\0${model}\0${lane}`, 16)}`
}

export function pickerRequestId(
  sessionId: string,
  model: string,
  messageKey: string,
  latestText: string,
  lane = "primary",
  transcriptPrefix = "",
): string {
  return `picker-${digest(
    `${sessionId}\0${model}\0${lane}\0${messageKey}\0${transcriptPrefix}\0${latestText}`,
    48,
  )}`
}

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

function terminal(record: RequestRecord): boolean {
  return ["completed", "needs_input", "failed"].includes(record.phase)
}

function finalText(record: RequestRecord): string {
  if (record.phase === "failed") {
    const detail = record.replies.filter((reply) => reply.kind === "error").at(-1)?.text
    const message = detail || record.error || "Claude Code failed this turn"
    const rateLimited =
      record.error === "rate_limit" || /(?:rate.?limit|session window)/i.test(message)
    const unavailable = ["channel_closed", "worker_stopped", "worker_restarted"].includes(
      record.error ?? "",
    )
    throw new PickerError(
      message,
      rateLimited ? 429 : unavailable ? 503 : 502,
      rateLimited ? "rate_limit" : unavailable ? "worker_unavailable" : "claude_error",
    )
  }
  const reply = record.replies
    .filter((item) => item.kind === "final" || item.kind === "question")
    .at(-1)
  if (!reply) {
    throw new PickerError(
      "Claude Code completed without a final Channel reply",
      502,
      "missing_reply",
    )
  }
  return reply.text
}

function safeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0
}

function usageFrom(snapshot: WorkerSnapshot | undefined): OpenAIUsage | undefined {
  const context = snapshot?.status?.context_window
  if (!context || typeof context !== "object") return undefined
  const current = (context as Record<string, unknown>).current_usage
  if (!current || typeof current !== "object") return undefined
  const values = current as Record<string, unknown>
  const prompt =
    safeNumber(values.input_tokens) +
    safeNumber(values.cache_creation_input_tokens) +
    safeNumber(values.cache_read_input_tokens)
  const completion = safeNumber(values.output_tokens)
  if (!prompt && !completion) return undefined
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  }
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

function pickerAdmissionKey(
  request: Request,
  body: OpenAIChatRequest,
  directory: string,
  providerId: string,
  models: readonly PickerModel[],
): string {
  const model = modelId(body.model, providerId, models)
  const sessionId = requiredHeader(request, "x-openclaude-session-id")
  const lane = pickerLane(request)
  return pickerWorkerId(directory, sessionId, model, lane)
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

function mappedError(error: unknown): PickerError {
  if (error instanceof PickerError) return error
  if (error instanceof OpenClaudeHttpError) {
    if (error.status === 409) return new PickerError(error.message, 409, "worker_busy")
    if (error.status === 404) return new PickerError(error.message, 404, "request_not_found")
    return new PickerError(error.message, 502, "channel_error")
  }
  if (error instanceof DOMException && error.name === "AbortError") {
    return new PickerError("OpenCode cancelled the provider request", 499, "cancelled")
  }
  const message = error instanceof Error ? error.message : String(error)
  if (/aborted/i.test(message))
    return new PickerError("OpenCode cancelled the provider request", 499, "cancelled")
  if (/exited|offline|disappeared|stopped|starting/i.test(message)) {
    return new PickerError(message, 503, "worker_unavailable")
  }
  return new PickerError(message || "OpenClaude provider failed", 500, "internal_error")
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

async function existingRequest(
  runtime: PickerRuntime,
  workerId: string,
  requestId: string,
  home: string | undefined,
  signal: AbortSignal,
  expectedGeneration: string,
): Promise<RequestRecord | undefined> {
  try {
    return await runtime.getRequest(workerId, requestId, {
      ...(home ? { home } : {}),
      signal,
      expectedGeneration,
    })
  } catch (error) {
    if (error instanceof OpenClaudeHttpError && error.status === 404) return undefined
    if (error instanceof Error && /offline|unknown openclaude worker/i.test(error.message)) {
      return undefined
    }
    throw error
  }
}

async function admitTurn(
  request: Request,
  body: OpenAIChatRequest,
  options: PickerBrokerOptions,
  providerId: string,
  models: readonly PickerModel[],
  runtime: PickerRuntime,
  ownWorker: (worker: WorkerSnapshot) => void | Promise<void>,
): Promise<AdmittedTurn> {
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
  const model = modelId(body.model, providerId, models)
  const sessionId = requiredHeader(request, "x-openclaude-session-id")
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
  const lane = pickerLane(request)
  const transcript = canonicalTranscript(body.messages)
  const prefixHash = digest(canonicalTranscript(body.messages, true), 64)
  const workerId = pickerWorkerId(options.directory, sessionId, model, lane)
  const requestId = pickerRequestId(sessionId, model, messageKey, turn.latest, lane, prefixHash)
  const owner = {
    kind: "opencode_picker" as const,
    provider_id: providerId,
    session_id: sessionId,
    agent: lane,
    model,
  }
  const launch = async (
    mode: "resume" | "restart" | "fresh",
    expectedPreviousGeneration: string | null,
  ) => {
    const launched = await runtime.startWorker({
      id: workerId,
      cwd: options.directory,
      worktreeMode: options.worktreeMode,
      model,
      permissionMode: options.permissionMode,
      resume: mode !== "fresh",
      replace: mode !== "resume",
      acceptDevelopmentChannelRisk: options.acceptDevelopmentChannelRisk,
      owner,
      expectedPreviousGeneration,
      ...(options.home ? { home: options.home } : {}),
    })
    await ownWorker(launched)
    return launched
  }

  const initial = await runtime.workerSnapshot(workerId, options.home)
  if (initial) {
    const sameOwner =
      initial.owner?.kind === owner.kind &&
      initial.owner.provider_id === owner.provider_id &&
      initial.owner.session_id === owner.session_id &&
      initial.owner.agent === owner.agent &&
      initial.owner.model === owner.model
    if (!sameOwner) {
      throw new PickerError(
        `worker ${workerId} is owned by a different OpenCode conversation`,
        409,
        "worker_owner_mismatch",
      )
    }
    await ownWorker(initial)
  }
  const needsReset = Boolean(
    initial &&
      (initial.picker_cursor?.reset_required ||
        !initial.picker_cursor ||
        initial.picker_cursor.transcript_hash !== prefixHash),
  )
  let worker = initial
  let startedFresh = false
  if (!worker?.online) {
    worker = await launch(needsReset ? "fresh" : "resume", initial?.generation ?? null)
    startedFresh = needsReset
    if (!worker.online && !needsReset) worker = await launch("restart", worker.generation)
  }
  if (!worker.online) {
    throw new PickerError(`Claude worker ${workerId} did not come online`, 503, "worker_offline")
  }

  let record = await existingRequest(
    runtime,
    workerId,
    requestId,
    options.home,
    request.signal,
    worker.generation,
  )
  const recordExisted = Boolean(record)
  if (
    !record &&
    (worker.active_request_id || worker.phase === "busy" || worker.phase === "waiting_permission")
  ) {
    throw new PickerError(
      `Claude worker ${workerId} is already handling ${worker.active_request_id ?? "another request"}`,
      409,
      "worker_busy",
    )
  }
  if (!record) {
    if (needsReset && !startedFresh) {
      worker = await launch("fresh", worker.generation)
      startedFresh = true
    }
    const prompt = !initial || needsReset || startedFresh ? turn.bootstrap : turn.latest
    try {
      record = await runtime.sendMessage(workerId, prompt, {
        requestId,
        ...(options.home ? { home: options.home } : {}),
        signal: request.signal,
        expectedGeneration: worker.generation,
      })
    } catch (error) {
      if (error instanceof OpenClaudeHttpError && error.status === 409) {
        // A same-id retry can overlap the short durable-admission window. Give
        // its record a moment to appear. A different busy request must not be
        // reset or stopped by this competing caller.
        for (let attempt = 0; attempt < 20 && !record; attempt++) {
          record = await existingRequest(
            runtime,
            workerId,
            requestId,
            options.home,
            request.signal,
            worker.generation,
          )
          if (!record) await Bun.sleep(25)
        }
        if (!record) {
          throw new PickerError(error.message, 409, "worker_busy")
        }
      } else {
        // Local delivery can win the race with a cancelled HTTP request. Treat
        // a non-conflict transport failure as uncertain and fence this exact
        // generation before allowing the visible conversation to continue.
        await resetTurn(
          {
            workerId,
            requestId,
            generation: worker.generation,
            prefixHash,
            expectedCursor: worker.picker_cursor ?? null,
          },
          options,
          runtime,
        )
        throw error
      }
    }
  }
  return {
    workerId,
    requestId,
    model,
    record,
    generation: worker.generation,
    transcript,
    prefixHash,
    expectedCursor: worker.picker_cursor ?? null,
    cursorAction:
      recordExisted && startedFresh
        ? "reset"
        : recordExisted &&
            worker.picker_cursor &&
            worker.picker_cursor.last_request_id !== requestId &&
            worker.picker_cursor.transcript_hash !== prefixHash
          ? "preserve"
          : "commit",
  }
}

function createAdmissionPool(): AdmissionPool {
  const tails = new Map<string, Promise<void>>()
  return {
    async run<T>(key: string, task: () => Promise<T>): Promise<T> {
      const previous = tails.get(key) ?? Promise.resolve()
      let release!: () => void
      const turn = new Promise<void>((resolve) => {
        release = resolve
      })
      const tail = previous.then(() => turn)
      tails.set(key, tail)
      await previous
      try {
        return await task()
      } finally {
        release()
        if (tails.get(key) === tail) tails.delete(key)
      }
    },
  }
}

async function resetTurn(
  turn: ResettableTurn,
  options: PickerBrokerOptions,
  runtime: PickerRuntime,
): Promise<void> {
  const reset = await runtime.writePickerCursor(
    turn.workerId,
    turn.generation,
    {
      transcript_hash: turn.prefixHash,
      last_request_id: turn.requestId,
      reset_required: true,
      updated_at: new Date().toISOString(),
    },
    turn.expectedCursor,
    options.home,
  )
  if (!reset) return
  await runtime.stopWorker(turn.workerId, options.home, turn.generation)
}

async function finishTurn(
  turn: AdmittedTurn,
  options: PickerBrokerOptions,
  runtime: PickerRuntime,
  signal: AbortSignal,
): Promise<Completion> {
  try {
    const record = terminal(turn.record)
      ? turn.record
      : await runtime.waitForRequest(turn.workerId, turn.requestId, {
          timeoutMs: options.waitSeconds * 1_000,
          ...(options.home ? { home: options.home } : {}),
          signal,
          expectedGeneration: turn.generation,
        })
    if (!terminal(record)) {
      throw new PickerError(
        `Claude is still working after ${options.waitSeconds} seconds; its picker conversation was invalidated and the matching worker generation was fenced for shutdown`,
        504,
        "turn_timeout",
      )
    }
    const text = finalText(record)
    if (turn.cursorAction === "commit") {
      await runtime.writePickerCursor(
        turn.workerId,
        turn.generation,
        {
          transcript_hash: digest(`${turn.transcript}\n\nAssistant: ${text}`, 64),
          last_request_id: turn.requestId,
          updated_at: new Date().toISOString(),
        },
        turn.expectedCursor,
        options.home,
      )
    } else if (turn.cursorAction === "reset") {
      await resetTurn(turn, options, runtime)
    }
    const snapshot = await runtime.workerSnapshot(turn.workerId, options.home)
    const usage = usageFrom(snapshot)
    return { record, text, ...(usage ? { usage } : {}) }
  } catch (error) {
    await resetTurn(turn, options, runtime)
    throw error
  }
}

function createCompletionPool(
  options: PickerBrokerOptions,
  runtime: PickerRuntime,
): CompletionPool {
  const entries = new Map<string, CompletionEntry>()
  const graceMs = Math.max(0, options.cancelGraceMs ?? 2_000)

  return {
    acquire(turn) {
      const key = `${turn.workerId}\0${turn.requestId}`
      let entry = entries.get(key)
      if (!entry) {
        const controller = new AbortController()
        entry = {
          controller,
          observers: 0,
          settled: false,
          cancelTimer: undefined,
          result: Promise.resolve(undefined as never),
        }
        const current = entry
        current.result = finishTurn(turn, options, runtime, controller.signal).finally(() => {
          current.settled = true
          if (current.cancelTimer) clearTimeout(current.cancelTimer)
          current.cancelTimer = undefined
          if (current.observers === 0) entries.delete(key)
        })
        entries.set(key, current)
      }
      if (entry.cancelTimer) clearTimeout(entry.cancelTimer)
      entry.cancelTimer = undefined
      entry.observers++
      let attached = true

      return {
        result: entry.result,
        detach(cancelled = false, reason?: unknown) {
          if (!attached) return
          attached = false
          entry.observers = Math.max(0, entry.observers - 1)
          if (entry.observers > 0) return
          if (entry.settled) {
            entries.delete(key)
            return
          }
          if (!cancelled || entry.cancelTimer) return
          entry.cancelTimer = setTimeout(() => {
            entry.cancelTimer = undefined
            if (!entry.settled && entry.observers === 0) entry.controller.abort(reason)
          }, graceMs)
        },
      }
    },
    async close() {
      const active = [...entries.values()]
      for (const entry of active) {
        if (entry.cancelTimer) clearTimeout(entry.cancelTimer)
        entry.cancelTimer = undefined
        if (!entry.settled) entry.controller.abort("OpenClaude picker broker closed")
      }
      await Promise.allSettled(active.map((entry) => entry.result))
      entries.clear()
    },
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
  const runtime = options.runtime ?? defaultRuntime
  const admissions = createAdmissionPool()
  const completions = createCompletionPool(options, runtime)
  const ownedWorkers = new Map<string, string>()
  const inflightAdmissions = new Set<Promise<AdmittedTurn>>()
  const token = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "")
  let closed = false

  const ownWorker = async (worker: WorkerSnapshot): Promise<void> => {
    if (closed) {
      await runtime.stopWorker(worker.id, options.home, worker.generation)
      throw new PickerError("OpenClaude picker broker is shutting down", 503, "broker_closed")
    }
    ownedWorkers.set(worker.id, worker.generation)
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 255,
    async fetch(request) {
      if (!authorized(request, token)) {
        return openAIError(new PickerError("unauthorized", 401, "unauthorized"))
      }
      if (closed) {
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
        const key = pickerAdmissionKey(request, body, options.directory, providerId, models)
        const admission = admissions.run(key, () =>
          admitTurn(request, body, options, providerId, models, runtime, ownWorker),
        )
        inflightAdmissions.add(admission)
        let turn: AdmittedTurn
        try {
          turn = await admission
        } finally {
          inflightAdmissions.delete(admission)
        }
        const lease = completions.acquire(turn)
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
    async close() {
      if (closed) return
      closed = true
      await server.stop(true)
      await Promise.allSettled([...inflightAdmissions])
      await completions.close()
      await Promise.allSettled(
        [...ownedWorkers].map(([id, generation]) =>
          runtime.stopWorker(id, options.home, generation),
        ),
      )
      ownedWorkers.clear()
    },
  }
}
