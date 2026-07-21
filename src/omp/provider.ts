import { randomUUID } from "node:crypto"
import { type ClaudeEffort, isClaudeEffort, setWorkerEffort } from "../manager.js"
import {
  type AdmittedTurn,
  createPickerSession,
  defaultPickerRuntime,
  mappedError,
  PICKER_MODELS,
  PickerError,
  type PickerModel,
  type PickerRuntime,
  type PickerSession,
  pickerRequestId,
  pickerWorkerId,
} from "../picker/core.js"
import type { PickerWorkerOwner, RequestRecord } from "../types.js"
import {
  AdvisorWorkers,
  buildAdvisorPrompt,
  isAdvisorContext,
  isAdvisorContinuation,
  parseAdvisorReply,
} from "./advisor.js"
import type {
  PiAssistantMessage,
  PiContext,
  PiModel,
  PiProviderConfig,
  PiProviderModelConfig,
  PiSimpleStreamOptions,
  PiUsage,
} from "./pi-types.js"
import { OmpAssistantStream } from "./stream.js"
import { extractOmpTurn } from "./transcript.js"

export const OMP_PICKER_PROVIDER_ID = "openclaude"
export const OMP_PICKER_API = "openclaude-channel"
const PROGRESS_POLL_MS = 1_000

// Claude Code's /effort accepts low|medium|high|xhigh|max; omp additionally
// offers "minimal", which maps to Claude's lowest level.
const PICKER_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const

function toClaudeEffort(reasoning: string | undefined): ClaudeEffort | undefined {
  if (!reasoning) return undefined
  if (reasoning === "minimal") return "low"
  return isClaudeEffort(reasoning) ? reasoning : undefined
}

export interface OmpPickerOptions {
  /** Used when the host omits SimpleStreamOptions.cwd. */
  defaultDirectory: string
  waitSeconds: number
  providerId?: string
  models?: readonly PickerModel[]
  home?: string
  runtime?: PickerRuntime
  cancelGraceMs?: number
  /** Fallback when the host omits SimpleStreamOptions.sessionId. */
  getSessionId(): string | undefined
  /** Applies a Claude Code thinking effort to a live worker (injectable for tests). */
  setEffort?: (workerId: string, level: ClaudeEffort, home?: string) => Promise<boolean>
}

export interface OmpPickerProvider {
  providerId: string
  models: readonly PickerModel[]
  providerConfig(): PiProviderConfig
  close(): Promise<void>
}

// Subscription usage flows through Claude Code and carries no per-token price,
// so cost is always zero (matching the provider's models config). Every usage
// object gets its own fresh cost object so omp's cost accumulators never alias
// one shared instance.
function zeroCost(): PiUsage["cost"] {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
}

function zeroUsage(): PiUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: zeroCost() }
}

function piUsage(
  turnUsage: { prompt_tokens: number; completion_tokens: number } | undefined,
): PiUsage {
  if (!turnUsage) return zeroUsage()
  return {
    input: turnUsage.prompt_tokens,
    output: turnUsage.completion_tokens,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: turnUsage.prompt_tokens + turnUsage.completion_tokens,
    cost: zeroCost(),
  }
}

/**
 * Emits one omp provider turn from a Channel worker request. Progress replies
 * stream as thinking deltas while Claude works; the final (or question) reply
 * streams as the assistant text.
 */
class TurnEmitter {
  private readonly message: PiAssistantMessage
  private thinkingIndex: number | undefined
  private thinkingText = ""
  private seenProgress = 0

  constructor(
    private readonly stream: OmpAssistantStream,
    providerId: string,
    modelId: string,
  ) {
    this.message = {
      role: "assistant",
      content: [],
      api: OMP_PICKER_API,
      provider: providerId,
      model: modelId,
      usage: zeroUsage(),
      stopReason: "stop",
      timestamp: Date.now(),
    }
    this.stream.push({ type: "start", partial: this.message })
  }

  progress(record: RequestRecord): void {
    const replies = record.replies.filter((reply) => reply.kind === "progress")
    for (; this.seenProgress < replies.length; this.seenProgress++) {
      const reply = replies[this.seenProgress]
      if (!reply?.text) continue
      const delta = this.thinkingIndex === undefined ? reply.text : `\n\n${reply.text}`
      if (this.thinkingIndex === undefined) {
        this.thinkingIndex = this.message.content.length
        this.message.content.push({ type: "thinking", thinking: "" })
        this.stream.push({
          type: "thinking_start",
          contentIndex: this.thinkingIndex,
          partial: this.message,
        })
      }
      this.thinkingText += delta
      this.message.content[this.thinkingIndex] = { type: "thinking", thinking: this.thinkingText }
      this.stream.push({
        type: "thinking_delta",
        contentIndex: this.thinkingIndex,
        delta,
        partial: this.message,
      })
    }
  }

  private closeThinking(): void {
    if (this.thinkingIndex === undefined) return
    this.stream.push({
      type: "thinking_end",
      contentIndex: this.thinkingIndex,
      content: this.thinkingText,
      partial: this.message,
    })
    this.thinkingIndex = undefined
  }

  done(text: string, usage: PiUsage): void {
    this.closeThinking()
    const contentIndex = this.message.content.length
    this.message.content.push({ type: "text", text: "" })
    this.stream.push({ type: "text_start", contentIndex, partial: this.message })
    this.message.content[contentIndex] = { type: "text", text }
    this.stream.push({ type: "text_delta", contentIndex, delta: text, partial: this.message })
    this.stream.push({ type: "text_end", contentIndex, content: text, partial: this.message })
    this.message.usage = usage
    this.message.stopReason = "stop"
    this.stream.push({ type: "done", reason: "stop", message: this.message })
  }

  /**
   * Finish the turn with a single tool call. Used by the advisor adapter to
   * synthesize an `advise` call from Claude's review reply. omp quarantines a
   * turn that calls any tool the advisor was not granted, so callers must only
   * emit tools that are in the advisor's set (advise/read/grep/glob).
   */
  toolCall(name: string, args: Record<string, unknown>, usage: PiUsage): void {
    this.closeThinking()
    const id = `oc-${randomUUID()}`
    const contentIndex = this.message.content.length
    const block = { type: "toolCall" as const, id, name, arguments: args }
    this.message.content.push(block)
    this.stream.push({ type: "toolcall_start", contentIndex, partial: this.message })
    this.stream.push({
      type: "toolcall_delta",
      contentIndex,
      delta: JSON.stringify(args),
      partial: this.message,
    })
    this.stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: this.message })
    this.message.usage = usage
    this.message.stopReason = "toolUse"
    this.stream.push({ type: "done", reason: "toolUse", message: this.message })
  }

  error(error: unknown, aborted: boolean): void {
    this.closeThinking()
    const mapped = mappedError(error)
    this.message.stopReason = aborted ? "aborted" : "error"
    this.message.errorMessage = mapped.message
    this.stream.push({
      type: "error",
      reason: aborted ? "aborted" : "error",
      error: this.message,
    })
  }
}

export function createOmpPickerProvider(options: OmpPickerOptions): OmpPickerProvider {
  const providerId = options.providerId ?? OMP_PICKER_PROVIDER_ID
  const models: PickerModel[] = options.models?.length
    ? [...new Set(options.models)]
    : ["sonnet", "opus", "fable"]
  const runtime = options.runtime ?? defaultPickerRuntime
  const setEffort = options.setEffort ?? setWorkerEffort
  const advisors = new AdvisorWorkers({
    waitSeconds: options.waitSeconds,
    ...(options.home ? { home: options.home } : {}),
    runtime,
  })
  // omp reports the session cwd per stream call, so worker ownership and
  // admission serialize per directory; each directory hashes to distinct
  // worker ids anyway.
  const sessions = new Map<string, PickerSession>()
  let closed = false
  const sessionFor = (directory: string): PickerSession => {
    const existing = sessions.get(directory)
    if (existing) return existing
    const created = createPickerSession(
      {
        directory,
        worktreeMode: "current",
        permissionMode: "bypass",
        acceptDevelopmentChannelRisk: true,
        waitSeconds: options.waitSeconds,
        ...(options.home ? { home: options.home } : {}),
        ...(options.cancelGraceMs !== undefined ? { cancelGraceMs: options.cancelGraceMs } : {}),
      },
      runtime,
    )
    sessions.set(directory, created)
    return created
  }

  const pollProgress = (
    turn: AdmittedTurn,
    emitter: TurnEmitter,
    finished: () => boolean,
  ): (() => void) => {
    let polling = false
    const timer = setInterval(() => {
      if (polling || finished()) return
      polling = true
      void runtime
        .getRequest(turn.workerId, turn.requestId, {
          ...(options.home ? { home: options.home } : {}),
          expectedGeneration: turn.generation,
        })
        .then((record) => {
          if (!finished()) emitter.progress(record)
        })
        .catch(() => undefined)
        .finally(() => {
          polling = false
        })
    }, PROGRESS_POLL_MS)
    timer.unref?.()
    return () => clearInterval(timer)
  }

  const runAdvisorStream = (
    model: PiModel,
    context: PiContext,
    streamOptions?: PiSimpleStreamOptions,
  ): OmpAssistantStream => {
    const stream = new OmpAssistantStream()
    const emitter = new TurnEmitter(stream, providerId, model.id)
    void (async () => {
      const signal = streamOptions?.signal
      try {
        if (closed) {
          throw new PickerError("OpenClaude picker is shutting down", 503, "broker_closed")
        }
        if (!models.includes(model.id as PickerModel)) {
          throw new PickerError(`unsupported OpenClaude model: ${model.id}`, 404, "unknown_model")
        }
        // The turn after a synthesized advise call re-enters with the tool
        // result appended; end it silently so the advisor loop closes without
        // spending a Claude turn.
        if (isAdvisorContinuation(context)) {
          emitter.done("No advice.", zeroUsage())
          return
        }
        const prompt = buildAdvisorPrompt(context)
        if (!prompt) {
          emitter.done("No advice.", zeroUsage())
          return
        }
        const directory = streamOptions?.cwd || options.defaultDirectory
        const sessionId = streamOptions?.sessionId || options.getSessionId() || "advisor"
        const workerId = pickerWorkerId(directory, sessionId, model.id, "advisor")
        const owner: PickerWorkerOwner = {
          kind: "omp_picker",
          provider_id: providerId,
          session_id: sessionId,
          agent: "advisor",
          model: model.id,
        }
        const turnSignal = signal ?? new AbortController().signal
        const generation = await advisors.ensureWorker(workerId, model.id, owner, directory)
        const result = await advisors.runTurn(workerId, generation, prompt, turnSignal)
        const usage = piUsage(result.usage)
        const decision = parseAdvisorReply(result.text)
        if (decision.kind === "silent") {
          emitter.done("No advice.", usage)
          return
        }
        emitter.toolCall(
          "advise",
          { note: decision.note, ...(decision.severity ? { severity: decision.severity } : {}) },
          usage,
        )
      } catch (error) {
        emitter.error(error, signal?.aborted ?? false)
      }
    })()
    return stream
  }

  const streamSimple = (
    model: PiModel,
    context: PiContext,
    streamOptions?: PiSimpleStreamOptions,
  ): OmpAssistantStream => {
    if (isAdvisorContext(context)) return runAdvisorStream(model, context, streamOptions)
    const stream = new OmpAssistantStream()
    const emitter = new TurnEmitter(stream, providerId, model.id)
    void (async () => {
      const signal = streamOptions?.signal
      let stopPolling: (() => void) | undefined
      let settled = false
      let onAbort: (() => void) | undefined
      try {
        if (closed) {
          throw new PickerError("OpenClaude picker is shutting down", 503, "broker_closed")
        }
        if (!models.includes(model.id as PickerModel)) {
          throw new PickerError(`unsupported OpenClaude model: ${model.id}`, 404, "unknown_model")
        }
        const directory = streamOptions?.cwd || options.defaultDirectory
        const session = sessionFor(directory)
        const sessionId = streamOptions?.sessionId || options.getSessionId() || "default"
        const lane = "main"
        const parsed = extractOmpTurn(context)
        const workerId = pickerWorkerId(directory, sessionId, model.id, lane)
        const effort = toClaudeEffort(streamOptions?.reasoning)
        const turn = await session.admit({
          workerId,
          requestId: pickerRequestId(
            sessionId,
            model.id,
            parsed.messageKey,
            parsed.latest,
            lane,
            parsed.prefixHash,
          ),
          model: model.id,
          owner: {
            kind: "omp_picker",
            provider_id: providerId,
            session_id: sessionId,
            agent: lane,
            model: model.id,
          },
          latest: parsed.latest,
          bootstrap: parsed.bootstrap,
          transcript: parsed.transcript,
          prefixHash: parsed.prefixHash,
          signal: signal ?? new AbortController().signal,
          // Apply the selected thinking effort to the live worker just before
          // the turn is delivered. Claude Code holds effort as session state, so
          // setEffort is a no-op when it already matches.
          ...(effort
            ? {
                prepare: async () => {
                  await setEffort(workerId, effort, options.home)
                },
              }
            : {}),
        })
        emitter.progress(turn.record)
        const lease = session.acquire(turn)
        onAbort = () => {
          lease.detach(true, signal?.reason)
          if (!settled) {
            settled = true
            stopPolling?.()
            emitter.error(signal?.reason ?? new DOMException("aborted", "AbortError"), true)
          }
        }
        if (signal?.aborted) {
          onAbort()
          return
        }
        signal?.addEventListener("abort", onAbort, { once: true })
        stopPolling = pollProgress(turn, emitter, () => settled)
        try {
          const completion = await lease.result
          if (!settled) {
            settled = true
            stopPolling()
            emitter.progress(completion.record)
            emitter.done(completion.text, piUsage(completion.usage))
          }
        } catch (error) {
          if (!settled) {
            settled = true
            stopPolling()
            emitter.error(error, false)
          }
        } finally {
          if (!signal?.aborted) lease.detach(false)
        }
      } catch (error) {
        if (!settled) {
          settled = true
          stopPolling?.()
          emitter.error(error, signal?.aborted ?? false)
        }
      } finally {
        if (onAbort) signal?.removeEventListener("abort", onAbort)
      }
    })()
    return stream
  }

  return {
    providerId,
    models,
    providerConfig(): PiProviderConfig {
      return {
        // Never contacted: streamSimple owns transport, but omp's provider
        // validation requires baseUrl and apiKey whenever models are defined.
        baseUrl: "http://127.0.0.1/openclaude-managed",
        apiKey: "openclaude-managed",
        api: OMP_PICKER_API,
        streamSimple,
        models: models.map(
          (id): PiProviderModelConfig => ({
            id,
            name: PICKER_MODELS[id],
            // Claude Code manages thinking itself; exposing the effort levels
            // lets omp's selector drive Claude Code's /effort per turn.
            reasoning: true,
            thinking: { mode: "effort", efforts: PICKER_EFFORTS, defaultLevel: "high" },
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            // Claude Code model aliases may resolve to different concrete
            // models and entitlements. Advertise the conservative generally
            // available window; Claude itself remains authoritative.
            contextWindow: 200_000,
            maxTokens: 64_000,
          }),
        ),
      }
    },
    async close(): Promise<void> {
      closed = true
      const closing = [...sessions.values()]
      sessions.clear()
      await Promise.allSettled([...closing.map((session) => session.close()), advisors.close()])
    },
  }
}
