import { createHash } from "node:crypto"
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
  PickerWorkerOwner,
  RequestRecord,
  StartWorkerOptions,
  WorkerSnapshot,
  WorktreeMode,
} from "../types.js"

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

export const defaultPickerRuntime: PickerRuntime = {
  workerSnapshot,
  startWorker,
  sendMessage,
  getRequest,
  waitForRequest,
  writePickerCursor,
  stopWorker,
}

export interface PickerCoreOptions {
  directory: string
  worktreeMode: WorktreeMode
  permissionMode: "bypass"
  acceptDevelopmentChannelRisk: true
  waitSeconds: number
  home?: string
  cancelGraceMs?: number
}

/** One fully-parsed picker turn, independent of the host harness's wire format. */
export interface PickerTurnInput {
  workerId: string
  requestId: string
  /** Claude model or alias handed to the worker launch. */
  model: string
  owner: PickerWorkerOwner
  latest: string
  bootstrap: string
  transcript: string
  prefixHash: string
  signal: AbortSignal
  /**
   * Optional hook run once the worker is confirmed online and idle, just before
   * this turn's prompt is delivered. Used to apply per-turn worker settings
   * (e.g. Claude Code thinking effort) that must be in place before the turn.
   * Skipped when a matching request already exists (a retry reuses the prior
   * turn's settings). Failures are swallowed so a settings hiccup never fails
   * the turn.
   */
  prepare?: () => Promise<void>
}

export interface AdmittedTurn {
  workerId: string
  requestId: string
  model: string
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

export interface PickerUsage {
  prompt_tokens: number
  completion_tokens: number
  total_tokens: number
}

export interface Completion {
  record: RequestRecord
  text: string
  usage?: PickerUsage
}

export interface CompletionLease {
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

export interface CompletionPool {
  acquire(turn: AdmittedTurn): CompletionLease
  close(): Promise<void>
}

export interface AdmissionPool {
  run<T>(key: string, task: () => Promise<T>): Promise<T>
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

export function digest(value: string, length = 32): string {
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

export function terminal(record: RequestRecord): boolean {
  return ["completed", "needs_input", "failed"].includes(record.phase)
}

export function finalText(record: RequestRecord): string {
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

export function usageFrom(snapshot: WorkerSnapshot | undefined): PickerUsage | undefined {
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

export function mappedError(error: unknown): PickerError {
  if (error instanceof PickerError) return error
  if (error instanceof OpenClaudeHttpError) {
    if (error.status === 409) return new PickerError(error.message, 409, "worker_busy")
    if (error.status === 404) return new PickerError(error.message, 404, "request_not_found")
    return new PickerError(error.message, 502, "channel_error")
  }
  if (error instanceof DOMException && error.name === "AbortError") {
    return new PickerError("the provider request was cancelled", 499, "cancelled")
  }
  const message = error instanceof Error ? error.message : String(error)
  if (/aborted/i.test(message))
    return new PickerError("the provider request was cancelled", 499, "cancelled")
  if (/exited|offline|disappeared|stopped|starting/i.test(message)) {
    return new PickerError(message, 503, "worker_unavailable")
  }
  return new PickerError(message || "OpenClaude provider failed", 500, "internal_error")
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

export async function admitTurn(
  input: PickerTurnInput,
  options: PickerCoreOptions,
  runtime: PickerRuntime,
  ownWorker: (worker: WorkerSnapshot) => void | Promise<void>,
): Promise<AdmittedTurn> {
  const { workerId, requestId, model, owner, prefixHash } = input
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
        `worker ${workerId} is owned by a different picker conversation`,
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
    input.signal,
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
    if (input.prepare) {
      try {
        await input.prepare()
      } catch {
        // Per-turn settings are best-effort; never fail the turn over them.
      }
    }
    const prompt = !initial || needsReset || startedFresh ? input.bootstrap : input.latest
    try {
      record = await runtime.sendMessage(workerId, prompt, {
        requestId,
        ...(options.home ? { home: options.home } : {}),
        signal: input.signal,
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
            input.signal,
            worker.generation,
          )
          if (!record) await Bun.sleep(25)
        }
        if (!record) {
          throw new PickerError(error.message, 409, "worker_busy")
        }
      } else {
        // Local delivery can win the race with a cancelled request. Treat a
        // non-conflict transport failure as uncertain and fence this exact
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
    transcript: input.transcript,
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

export function createAdmissionPool(): AdmissionPool {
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
  options: PickerCoreOptions,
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
  options: PickerCoreOptions,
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
      // Match how both adapters re-canonicalize this reply next turn: the
      // assistant entry is the trimmed text, and an empty reply contributes no
      // entry at all. Hashing the raw text would never match the next turn's
      // prefix and would force a spurious worker replacement every time.
      const entry = text.trim()
      await runtime.writePickerCursor(
        turn.workerId,
        turn.generation,
        {
          transcript_hash: digest(
            entry ? `${turn.transcript}\n\nAssistant: ${entry}` : turn.transcript,
            64,
          ),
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

export function createCompletionPool(
  options: PickerCoreOptions,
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
        if (!entry.settled) entry.controller.abort("OpenClaude picker closed")
      }
      await Promise.allSettled(active.map((entry) => entry.result))
      entries.clear()
    },
  }
}

/**
 * Shared owner/admission/lifecycle engine for one picker frontend instance.
 * Frontends parse their own wire format into PickerTurnInput, then run turns
 * through this session so retries deduplicate and shutdown stops owned workers.
 */
export interface PickerSession {
  admit(input: PickerTurnInput): Promise<AdmittedTurn>
  acquire(turn: AdmittedTurn): CompletionLease
  close(): Promise<void>
  readonly closed: boolean
}

export function createPickerSession(
  options: PickerCoreOptions,
  runtime: PickerRuntime = defaultPickerRuntime,
): PickerSession {
  const admissions = createAdmissionPool()
  const completions = createCompletionPool(options, runtime)
  const ownedWorkers = new Map<string, string>()
  const inflightAdmissions = new Set<Promise<AdmittedTurn>>()
  let closed = false

  const ownWorker = async (worker: WorkerSnapshot): Promise<void> => {
    if (closed) {
      await runtime.stopWorker(worker.id, options.home, worker.generation)
      throw new PickerError("OpenClaude picker is shutting down", 503, "broker_closed")
    }
    ownedWorkers.set(worker.id, worker.generation)
  }

  return {
    get closed() {
      return closed
    },
    admit(input) {
      if (closed) {
        return Promise.reject(
          new PickerError("OpenClaude picker is shutting down", 503, "broker_closed"),
        )
      }
      const admission = admissions.run(input.workerId, () =>
        admitTurn(input, options, runtime, ownWorker),
      )
      inflightAdmissions.add(admission)
      admission.catch(() => undefined).finally(() => inflightAdmissions.delete(admission))
      return admission
    },
    acquire(turn) {
      return completions.acquire(turn)
    },
    async close() {
      if (closed) return
      closed = true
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
