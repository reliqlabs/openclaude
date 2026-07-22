import { createHash } from "node:crypto"
import {
  getRequest,
  OpenClaudeHttpError,
  sendMessage,
  waitForRequest,
  workerSnapshot,
} from "../client.js"
import { startWorker, stopWorker } from "../manager.js"
import { canonicalToolCallEntry } from "../omp/tool-protocol.js"
import { MISSING_ACTIVE_REQUEST_ERROR } from "../runtime/reconcile.js"
import { writePickerCursor } from "../runtime/state.js"
import type {
  HostToolCall,
  HostToolChoice,
  HostToolSpec,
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

/**
 * Host-side budgets for Claude Code's current family aliases. Their live
 * sessions report 1M context; output stays conservative because replies cross
 * bounded Channel records. Claude Code remains authoritative when an account,
 * gateway, or environment setting imposes a lower live-session limit.
 */
export const PICKER_MODEL_LIMITS = {
  sonnet: { context: 1_000_000, output: 64_000 },
  opus: { context: 1_000_000, output: 64_000 },
  fable: { context: 1_000_000, output: 64_000 },
} as const satisfies Record<PickerModel, { context: number; output: number }>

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
      hostTools?: HostToolSpec[]
      hostToolChoice?: HostToolChoice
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
  permissionMode: "bypass" | "manual" | "plan"
  acceptDevelopmentChannelRisk: true
  tools?: string[]
  strictMcpConfig?: boolean
  settingSources?: StartWorkerOptions["settingSources"]
  disableAutoMemory?: boolean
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
  /** Host-owned tools offered to this turn; omitted for ordinary Channel requests. */
  hostTools?: HostToolSpec[]
  /** Host enforcement policy for the offered tool catalog. */
  hostToolChoice?: HostToolChoice
  signal: AbortSignal
  /**
   * Optional hook run once the worker is confirmed online and idle, just before
   * this turn's prompt is delivered. Used to apply per-turn worker settings
   * (e.g. Claude Code thinking effort) that must be in place before the turn.
   * Skipped when a matching request already exists (a retry reuses the prior
   * turn's settings). Failures reject admission before any prompt is sent.
   */
  prepare?: (generation: string, signal: AbortSignal) => Promise<void>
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
  run<T>(key: string, signal: AbortSignal, task: () => Promise<T>): Promise<T>
}

const WORKER_STOP_ATTEMPTS = 3

/** Retry one generation-fenced stop through transient lifecycle failures. */
export async function stopWorkerGenerationWithRetry<T>(stop: () => Promise<T>): Promise<T> {
  let lastError: unknown
  for (let attempt = 1; attempt <= WORKER_STOP_ATTEMPTS; attempt++) {
    try {
      return await stop()
    } catch (error) {
      lastError = error
      if (attempt < WORKER_STOP_ATTEMPTS) await Bun.sleep(25 * attempt)
    }
  }
  throw lastError
}

/**
 * Stop every exact worker generation in an ownership map. Successful targets
 * are removed immediately; failures stay owned and are retried so shutdown
 * never forgets a worker merely because tmux had a transient error.
 */
export async function stopOwnedWorkerGenerations(
  owned: Map<string, string>,
  stop: (id: string, generation: string) => Promise<unknown>,
): Promise<void> {
  let failures: unknown[] = []
  for (let attempt = 1; attempt <= WORKER_STOP_ATTEMPTS; attempt++) {
    const targets = [...owned]
    if (!targets.length) return
    const results = await Promise.allSettled(
      targets.map(([id, generation]) => stop(id, generation)),
    )
    failures = []
    for (let index = 0; index < targets.length; index++) {
      const target = targets[index]
      const result = results[index]
      if (!target || !result) continue
      const [id, generation] = target
      if (result.status === "fulfilled") {
        if (owned.get(id) === generation) owned.delete(id)
      } else if (owned.get(id) === generation) {
        failures.push(result.reason)
      }
    }
    if (!owned.size) return
    if (attempt < WORKER_STOP_ATTEMPTS) {
      await new Promise<void>((resolve) => setTimeout(resolve, 25 * attempt))
    }
  }
  throw new AggregateError(
    failures,
    `failed to stop ${owned.size} OpenClaude worker generation${owned.size === 1 ? "" : "s"}`,
  )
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
  return ["tool_call", "completed", "needs_input", "failed"].includes(record.phase)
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
  if (record.phase === "tool_call") {
    const toolCall = finalHostToolCall(record)
    if (!toolCall) {
      throw new PickerError(
        "Claude Code produced a malformed OMP tool-call reply or violated its stored host-tool contract",
        502,
        "invalid_tool_call",
      )
    }
    return record.replies.find((item) => item.kind === "tool")?.text ?? ""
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

export function finalHostToolCall(record: RequestRecord): HostToolCall | undefined {
  if (record.phase !== "tool_call") return undefined
  if (!Array.isArray(record.replies)) return undefined
  const terminalReplies = record.replies.filter((item) => item?.kind !== "progress")
  if (terminalReplies.length !== 1 || terminalReplies[0]?.kind !== "tool") return undefined
  const reply = terminalReplies[0]
  const toolCall = reply.tool_call
  if (!validHostToolCall(toolCall) || !hostToolCallMatchesContract(record, toolCall)) {
    return undefined
  }
  return reply.text === canonicalToolCallEntry(toolCall) ? toolCall : undefined
}

function validHostToolCall(value: unknown): value is HostToolCall {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const candidate = value as Partial<HostToolCall>
  return (
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    typeof candidate.name === "string" &&
    candidate.name.length > 0 &&
    Boolean(candidate.arguments) &&
    typeof candidate.arguments === "object" &&
    !Array.isArray(candidate.arguments)
  )
}

function hostToolCallMatchesContract(record: RequestRecord, call: HostToolCall): boolean {
  const tools: unknown = record.host_tools
  if (!Array.isArray(tools) || tools.length === 0) return false
  const names = new Set<string>()
  for (const value of tools) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false
    const tool = value as Record<string, unknown>
    if (
      typeof tool.name !== "string" ||
      !tool.name ||
      (tool.description !== undefined && typeof tool.description !== "string") ||
      !tool.input_schema ||
      typeof tool.input_schema !== "object" ||
      Array.isArray(tool.input_schema) ||
      names.has(tool.name)
    ) {
      return false
    }
    names.add(tool.name)
  }
  if (!names.has(call.name)) return false

  const choice: unknown = record.host_tool_choice
  if (choice === undefined || choice === "auto" || choice === "any" || choice === "required") {
    return true
  }
  if (choice === "none" || !choice || typeof choice !== "object" || Array.isArray(choice)) {
    return false
  }
  const candidate = choice as Record<string, unknown>
  if (candidate.type === "tool") {
    return typeof candidate.name === "string" && candidate.name === call.name
  }
  if (candidate.type !== "function") return false
  if (typeof candidate.name === "string") return candidate.name === call.name
  const nested = candidate.function
  return (
    Boolean(nested) &&
    typeof nested === "object" &&
    !Array.isArray(nested) &&
    (nested as Record<string, unknown>).name === call.name
  )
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

function sameOptionalSet(left: string[] | undefined, right: string[] | undefined): boolean {
  if (!left || !right) return left === right
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort())
}

function samePickerLaunchPolicy(
  snapshot: WorkerSnapshot,
  model: string,
  options: PickerCoreOptions,
): boolean {
  const launch = snapshot.launch
  return (
    launch?.model === model &&
    launch.permission_mode === options.permissionMode &&
    sameOptionalSet(launch.tools, options.tools) &&
    launch.strict_mcp_config === (options.strictMcpConfig ? true : undefined) &&
    sameOptionalSet(launch.setting_sources, options.settingSources) &&
    launch.disable_auto_memory === (options.disableAutoMemory ? true : undefined)
  )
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
      // Picker mode is an explicit unattended opt-in. Unlike named workers,
      // its model transport has no UI in which to answer workspace trust.
      acceptWorkspaceTrust: true,
      ...(options.tools !== undefined ? { tools: options.tools } : {}),
      ...(options.strictMcpConfig ? { strictMcpConfig: true } : {}),
      ...(options.settingSources !== undefined ? { settingSources: options.settingSources } : {}),
      ...(options.disableAutoMemory ? { disableAutoMemory: true } : {}),
      signal: input.signal,
      owner,
      expectedPreviousGeneration,
      ...(options.home ? { home: options.home } : {}),
    })
    await ownWorker(launched)
    return launched
  }

  let initial = await runtime.workerSnapshot(workerId, options.home)
  let policyReset = false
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
    if (!samePickerLaunchPolicy(initial, model, options)) {
      const initialGeneration = initial.generation
      const stopped = await stopWorkerGenerationWithRetry(() =>
        runtime.stopWorker(workerId, options.home, initialGeneration),
      )
      if (!stopped) {
        throw new PickerError(
          `worker ${workerId} changed while its picker launch policy was being replaced`,
          503,
          "worker_unavailable",
        )
      }
      initial = stopped
      policyReset = true
    }
  }
  const needsReset = Boolean(
    initial &&
      (policyReset ||
        initial.picker_cursor?.reset_required ||
        !initial.picker_cursor ||
        initial.picker_cursor.transcript_hash !== prefixHash),
  )
  let worker = initial
  let startedFresh = false
  if (
    owner.kind === "omp_picker" &&
    worker?.active_request_id &&
    worker.error?.startsWith(`${MISSING_ACTIVE_REQUEST_ERROR}:`)
  ) {
    const activeRecord = await existingRequest(
      runtime,
      workerId,
      worker.active_request_id,
      options.home,
      input.signal,
      worker.generation,
    )
    if (!activeRecord) {
      // A capture worker cannot repair a missing request. Fence its exact
      // generation and rebuild from OMP's transcript instead of repeating the
      // same busy response indefinitely. Confirm absence first so a Claude
      // error string cannot spoof this internal recovery state.
      worker = await launch("fresh", worker.generation)
      startedFresh = true
    }
  }
  if (!worker?.online) {
    // A retained non-starting generation can still own a live tmux after its
    // Channel bridge crashes. Resume-without-replace deliberately refuses that
    // shape; restart the exact generation so manager cleanup fences the old
    // process before resuming its Claude session. A genuinely starting worker
    // may simply need its existing startup prompt/bridge to finish.
    const recoveryMode = needsReset
      ? "fresh"
      : initial && initial.phase !== "starting"
        ? "restart"
        : "resume"
    worker = await launch(recoveryMode, initial?.generation ?? null)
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
    const diagnostic = worker.error ? `: ${worker.error}` : ""
    throw new PickerError(
      `Claude worker ${workerId} is already handling ${worker.active_request_id ?? "another request"}${diagnostic}`,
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
      await input.prepare(worker.generation, input.signal)
    }
    const prompt = !initial || needsReset || startedFresh ? input.bootstrap : input.latest
    try {
      record = await runtime.sendMessage(workerId, prompt, {
        requestId,
        ...(input.hostTools ? { hostTools: input.hostTools } : {}),
        ...(input.hostToolChoice !== undefined ? { hostToolChoice: input.hostToolChoice } : {}),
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
        await resetTurnAfterFailure(
          {
            workerId,
            requestId,
            generation: worker.generation,
            prefixHash,
            expectedCursor: worker.picker_cursor ?? null,
          },
          options,
          runtime,
          error,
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
    async run<T>(key: string, signal: AbortSignal, task: () => Promise<T>): Promise<T> {
      const previous = tails.get(key) ?? Promise.resolve()
      let releaseGate!: () => void
      const turn = new Promise<void>((resolve) => {
        releaseGate = resolve
      })
      const tail = previous.then(() => turn)
      tails.set(key, tail)
      let released = false
      const release = () => {
        if (released) return
        released = true
        releaseGate()
        const cleanup = () => {
          if (tails.get(key) === tail) tails.delete(key)
        }
        void tail.then(cleanup, cleanup)
      }
      try {
        if (signal.aborted) throw signal.reason ?? new DOMException("aborted", "AbortError")
        await new Promise<void>((resolve, reject) => {
          let settled = false
          const cleanup = () => signal.removeEventListener("abort", onAbort)
          const onAbort = () => {
            if (settled) return
            settled = true
            cleanup()
            reject(signal.reason ?? new DOMException("aborted", "AbortError"))
          }
          signal.addEventListener("abort", onAbort, { once: true })
          void previous.then(
            () => {
              if (settled) return
              settled = true
              cleanup()
              resolve()
            },
            (error) => {
              if (settled) return
              settled = true
              cleanup()
              reject(error)
            },
          )
          if (signal.aborted) onAbort()
        })
        if (signal.aborted) throw signal.reason ?? new DOMException("aborted", "AbortError")
        return await task()
      } finally {
        release()
      }
    },
  }
}

async function resetTurn(
  turn: ResettableTurn,
  options: PickerCoreOptions,
  runtime: PickerRuntime,
): Promise<void> {
  const failures: unknown[] = []
  let stopGeneration = false
  try {
    stopGeneration = await runtime.writePickerCursor(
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
  } catch (error) {
    // Cursor persistence is uncertain. Contain the exact generation anyway;
    // bookkeeping failure must not leave an abandoned native-tool turn alive.
    failures.push(error)
    stopGeneration = true
  }
  if (stopGeneration) {
    const pending = new Map([[turn.workerId, turn.generation]])
    try {
      await stopOwnedWorkerGenerations(pending, (id, generation) =>
        runtime.stopWorker(id, options.home, generation),
      )
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) {
    throw new AggregateError(failures, "failed to persist and contain picker turn reset")
  }
}

async function resetTurnAfterFailure(
  turn: ResettableTurn,
  options: PickerCoreOptions,
  runtime: PickerRuntime,
  originalError: unknown,
): Promise<never> {
  try {
    await resetTurn(turn, options, runtime)
  } catch (cleanupError) {
    // The original transport/timeout/cancellation is the provider contract.
    // Retain cleanup diagnostics as a cause while ownership stays registered
    // for close() to retry the exact generation.
    if (originalError instanceof Error && !("cause" in originalError)) {
      try {
        Object.defineProperty(originalError, "cause", {
          value: cleanupError,
          configurable: true,
        })
      } catch {
        // A frozen error still remains the primary failure.
      }
    }
  }
  throw originalError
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
    if (signal.aborted) throw signal.reason ?? new DOMException("aborted", "AbortError")
    const snapshot = await runtime.workerSnapshot(turn.workerId, options.home)
    if (signal.aborted) throw signal.reason ?? new DOMException("aborted", "AbortError")
    const usage = snapshot?.generation === turn.generation ? usageFrom(snapshot) : undefined
    return { record, text, ...(usage ? { usage } : {}) }
  } catch (error) {
    return resetTurnAfterFailure(turn, options, runtime, error)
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
  /** Retain a verified same-owner generation so close can retry containment. */
  retainWorker(id: string, generation: string): void
  /** Stop and forget one worker generation owned by this session. */
  releaseWorker(id: string, generation: string): Promise<void>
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
  const lifecycle = new AbortController()
  let closed = false
  let closing: Promise<void> | undefined

  const ownWorker = async (worker: WorkerSnapshot): Promise<void> => {
    ownedWorkers.set(worker.id, worker.generation)
    if (closed) {
      await stopWorkerGenerationWithRetry(() =>
        runtime.stopWorker(worker.id, options.home, worker.generation),
      )
      if (ownedWorkers.get(worker.id) === worker.generation) ownedWorkers.delete(worker.id)
      throw new PickerError("OpenClaude picker is shutting down", 503, "broker_closed")
    }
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
      const signal = AbortSignal.any([input.signal, lifecycle.signal])
      const admission = admissions.run(input.workerId, signal, () =>
        admitTurn({ ...input, signal }, options, runtime, ownWorker),
      )
      inflightAdmissions.add(admission)
      admission.catch(() => undefined).finally(() => inflightAdmissions.delete(admission))
      return admission
    },
    acquire(turn) {
      return completions.acquire(turn)
    },
    retainWorker(id, generation) {
      ownedWorkers.set(id, generation)
    },
    async releaseWorker(id, generation) {
      if (ownedWorkers.get(id) !== generation) return
      const stopped = await stopWorkerGenerationWithRetry(() =>
        runtime.stopWorker(id, options.home, generation),
      )
      if (!stopped) {
        const latest = await runtime.workerSnapshot(id, options.home)
        if (latest) {
          throw new PickerError(
            `worker ${id} changed before generation ${generation} could be released`,
            503,
            "worker_unavailable",
          )
        }
      }
      if (ownedWorkers.get(id) === generation) ownedWorkers.delete(id)
    },
    close() {
      if (!closed) {
        closed = true
        lifecycle.abort(new DOMException("OpenClaude picker closed", "AbortError"))
      }
      if (closing) return closing
      const operation = (async () => {
        await Promise.allSettled([completions.close(), ...inflightAdmissions])
        await stopOwnedWorkerGenerations(ownedWorkers, (id, generation) =>
          runtime.stopWorker(id, options.home, generation),
        )
      })()
      closing = operation
      void operation.catch(() => {
        // Keep failed entries and allow an explicit later close() call to
        // retry a failure that persisted through the bounded first pass.
        if (closing === operation) closing = undefined
      })
      return operation
    },
  }
}
