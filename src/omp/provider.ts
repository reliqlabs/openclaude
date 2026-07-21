import { randomUUID } from "node:crypto"
import { type ClaudeEffort, isClaudeEffort, setWorkerEffort } from "../manager.js"
import {
  type AdmittedTurn,
  createPickerSession,
  defaultPickerRuntime,
  digest,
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
  advisorClaudeTools,
  advisorInstructionKey,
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
const OMP_TO_CLAUDE_TOOLS = {
  read: "Read",
  grep: "Grep",
  glob: "Glob",
  bash: "Bash",
  edit: "Edit",
  write: "Write",
  web_search: "WebSearch",
} as const
const MUTATING_CLAUDE_TOOLS = new Set(["Bash", "Edit", "Write"])

interface OmpLaunchPolicy {
  key: string
  lane: string
  permissionMode: "bypass" | "plan"
  tools: string[]
}

function ompLaunchPolicy(context: PiContext, forceNoTools: boolean): OmpLaunchPolicy {
  const names = forceNoTools
    ? []
    : (Array.isArray(context.tools) ? context.tools : [])
        .map((tool) =>
          tool && typeof tool === "object" && typeof (tool as { name?: unknown }).name === "string"
            ? (tool as { name: string }).name
            : undefined,
        )
        .filter((name): name is string => Boolean(name))
  const tools = [
    ...new Set(
      names.flatMap((name) =>
        Object.hasOwn(OMP_TO_CLAUDE_TOOLS, name)
          ? [OMP_TO_CLAUDE_TOOLS[name as keyof typeof OMP_TO_CLAUDE_TOOLS]]
          : [],
      ),
    ),
  ].sort()
  const permissionMode = tools.some((tool) => MUTATING_CLAUDE_TOOLS.has(tool)) ? "bypass" : "plan"
  const signature = `${permissionMode}\0${tools.join("\0")}`
  return {
    key: digest(signature, 16),
    // Ordinary turns keep one deterministic worker id across grant changes.
    // The picker core then generation-fences the old policy before relaunch,
    // including after a host crash. Explicit no-tool and one-shot side turns
    // remain on their separate disposable lane.
    lane: forceNoTools ? "side" : "primary",
    permissionMode,
    tools,
  }
}

// Claude Code's /effort accepts low|medium|high|xhigh|max; omp additionally
// offers "minimal", which maps to Claude's lowest level.
const PICKER_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const

function toClaudeEffort(
  reasoning: string | undefined,
  disableReasoning = false,
): ClaudeEffort | undefined {
  // Claude Code has no true "off" effort. omp represents its off selection as
  // disableReasoning=true; clamp that request to Claude's lowest supported
  // level so a persistent worker cannot retain a prior high/xhigh setting.
  if (disableReasoning) return "low"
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
  setEffort?: (
    workerId: string,
    level: ClaudeEffort,
    home?: string,
    expectedGeneration?: string,
    signal?: AbortSignal,
  ) => Promise<boolean>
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
    this.message.errorStatus = aborted ? 499 : mapped.status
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
  const ensureEffort = async (
    workerId: string,
    effort: ClaudeEffort,
    generation: string,
    signal?: AbortSignal,
  ): Promise<void> => {
    let applied = false
    try {
      applied = await setEffort(workerId, effort, options.home, generation, signal)
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason ?? error
      }
      throw new PickerError(
        `Claude Code could not apply thinking effort ${effort}: ${error instanceof Error ? error.message : String(error)}`,
        503,
        "effort_not_applied",
      )
    }
    if (!applied) {
      throw new PickerError(
        `Claude Code did not confirm thinking effort ${effort} before dispatch`,
        503,
        "effort_not_applied",
      )
    }
  }
  const advisors = new AdvisorWorkers({
    waitSeconds: options.waitSeconds,
    ...(options.home ? { home: options.home } : {}),
    runtime,
  })
  // omp reports the session cwd per stream call, so worker ownership and
  // admission serialize per directory; each directory hashes to distinct
  // worker ids anyway.
  const sessions = new Map<string, PickerSession>()
  const sideTails = new Map<string, Promise<void>>()
  const mainTails = new Map<string, Promise<void>>()
  const advisorTails = new Map<string, Promise<void>>()
  const primedAdvisors = new Set<string>()
  const streamTasks = new Set<Promise<void>>()
  const lifecycle = new AbortController()
  let closed = false
  let closing: Promise<void> | undefined
  const trackStreamTask = (operation: Promise<void>): void => {
    streamTasks.add(operation)
    void operation.then(
      () => streamTasks.delete(operation),
      () => streamTasks.delete(operation),
    )
  }
  const reserveTail = async (
    tails: Map<string, Promise<void>>,
    key: string,
    signal?: AbortSignal,
  ): Promise<() => void> => {
    const previous = tails.get(key) ?? Promise.resolve()
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve
    })
    const tail = previous.then(() => gate)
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
      if (!signal) {
        await previous
      } else {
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
      }
    } catch (error) {
      // Keep this tail chained behind the active predecessor even when this
      // waiter leaves early, so a later caller cannot bypass the live turn.
      release()
      throw error
    }
    return release
  }
  const sessionFor = (directory: string, policy: OmpLaunchPolicy): PickerSession => {
    const key = `${policy.key}\0${directory}`
    const existing = sessions.get(key)
    if (existing) return existing
    const created = createPickerSession(
      {
        directory,
        worktreeMode: "current",
        permissionMode: policy.permissionMode,
        acceptDevelopmentChannelRisk: true,
        tools: policy.tools,
        strictMcpConfig: true,
        settingSources: [],
        disableAutoMemory: true,
        waitSeconds: options.waitSeconds,
        ...(options.home ? { home: options.home } : {}),
        // Omp gives session_shutdown handlers only two seconds. Lifecycle close
        // must abort a Channel turn immediately so exact worker cleanup starts
        // inside that host deadline; callers may opt into a grace only for
        // tests or specialized embedding.
        cancelGraceMs: options.cancelGraceMs ?? 0,
      },
      runtime,
    )
    sessions.set(key, created)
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
    trackStreamTask(
      (async () => {
        const turnSignal = streamOptions?.signal
          ? AbortSignal.any([streamOptions.signal, lifecycle.signal])
          : lifecycle.signal
        let releaseAdvisor: (() => void) | undefined
        try {
          if (closed) {
            throw new PickerError("OpenClaude picker is shutting down", 503, "broker_closed")
          }
          if (!models.includes(model.id as PickerModel)) {
            throw new PickerError(`unsupported OpenClaude model: ${model.id}`, 404, "unknown_model")
          }
          if (turnSignal.aborted) {
            throw turnSignal.reason ?? new DOMException("aborted", "AbortError")
          }
          // The turn after a synthesized advise call re-enters with the tool
          // result appended; end it silently so the advisor loop closes without
          // spending a Claude turn.
          if (isAdvisorContinuation(context)) {
            emitter.done("No advice.", zeroUsage())
            return
          }
          if (!buildAdvisorPrompt(context, false)) {
            emitter.done("No advice.", zeroUsage())
            return
          }
          const directory = streamOptions?.cwd || options.defaultDirectory
          const sessionId = streamOptions?.sessionId || options.getSessionId() || "advisor"
          releaseAdvisor = await reserveTail(
            advisorTails,
            `${directory}\0${sessionId}\0${model.id}`,
            turnSignal,
          )
          if (closed) {
            throw new PickerError("OpenClaude picker is shutting down", 503, "broker_closed")
          }
          if (turnSignal.aborted) {
            throw turnSignal.reason ?? new DOMException("aborted", "AbortError")
          }
          const tools = advisorClaudeTools(context)
          const instructionKey = advisorInstructionKey(context)
          // Keep one stable id so a provider restart can discover and fence the
          // previous advisor generation. The policy key rotates that generation
          // when grants or standing instructions change; an untracked persisted
          // generation is treated as crash residue.
          const workerId = pickerWorkerId(directory, sessionId, model.id, "advisor")
          const advisorPolicyKey = digest(`${tools.join("\0")}\0${instructionKey}`, 16)
          const owner: PickerWorkerOwner = {
            kind: "omp_picker",
            provider_id: providerId,
            session_id: sessionId,
            agent: "advisor",
            model: model.id,
          }
          const advisorWorker = await advisors.ensureWorker(
            workerId,
            model.id,
            owner,
            directory,
            tools,
            advisorPolicyKey,
            turnSignal,
          )
          if (advisorWorker.freshSession) primedAdvisors.delete(workerId)
          const includeStandingInstructions = !primedAdvisors.has(workerId)
          const prompt = buildAdvisorPrompt(context, includeStandingInstructions)
          if (!prompt) {
            emitter.done("No advice.", zeroUsage())
            return
          }
          const effort = toClaudeEffort(streamOptions?.reasoning, streamOptions?.disableReasoning)
          if (effort) {
            await ensureEffort(workerId, effort, advisorWorker.generation, turnSignal)
          }
          const result = await advisors.runTurn(
            workerId,
            advisorWorker.generation,
            prompt,
            turnSignal,
            () => primedAdvisors.add(workerId),
          )
          if (turnSignal.aborted) {
            throw turnSignal.reason ?? new DOMException("aborted", "AbortError")
          }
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
          emitter.error(error, turnSignal.aborted)
        } finally {
          releaseAdvisor?.()
        }
      })(),
    )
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
    trackStreamTask(
      (async () => {
        const turnSignal = streamOptions?.signal
          ? AbortSignal.any([streamOptions.signal, lifecycle.signal])
          : lifecycle.signal
        let stopPolling: (() => void) | undefined
        let settled = false
        let onAbort: (() => void) | undefined
        let releaseOneShotSide: (() => void) | undefined
        let releaseMain: (() => void) | undefined
        let disposableWorker:
          | { session: PickerSession; workerId: string; generation: string }
          | undefined
        let disposableLane:
          | { session: PickerSession; workerId: string; owner: PickerWorkerOwner }
          | undefined
        try {
          if (closed) {
            throw new PickerError("OpenClaude picker is shutting down", 503, "broker_closed")
          }
          if (!models.includes(model.id as PickerModel)) {
            throw new PickerError(`unsupported OpenClaude model: ${model.id}`, 404, "unknown_model")
          }
          const directory = streamOptions?.cwd || options.defaultDirectory
          const sessionId = streamOptions?.sessionId || options.getSessionId() || "default"
          const sideMarker = sessionId.indexOf(":side:")
          const oneShotSide = sideMarker >= 0
          const toolChoice = streamOptions?.toolChoice
          if (toolChoice !== undefined && toolChoice !== "auto" && toolChoice !== "none") {
            throw new PickerError(
              "OpenClaude cannot satisfy omp required or specific tool choices because Claude Code native tools do not produce omp tool calls",
              409,
              "unsupported_tool_choice",
            )
          }
          const policy = ompLaunchPolicy(context, oneShotSide || toolChoice === "none")
          const workerSessionId = oneShotSide
            ? `${sessionId.slice(0, sideMarker) || "default"}:side`
            : sessionId
          if (oneShotSide) {
            releaseOneShotSide = await reserveTail(
              sideTails,
              `${directory}\0${workerSessionId}\0${model.id}\0${policy.key}`,
              turnSignal,
            )
            if (closed) {
              throw new PickerError("OpenClaude picker is shutting down", 503, "broker_closed")
            }
            if (turnSignal.aborted) {
              throw turnSignal.reason ?? new DOMException("aborted", "AbortError")
            }
          }
          const session = sessionFor(directory, policy)
          const lane = policy.lane
          const parsed = extractOmpTurn(context)
          const workerId = pickerWorkerId(directory, workerSessionId, model.id, lane)
          if (!oneShotSide) {
            // Policy-specific picker sessions share this policy-independent
            // worker id. Hold one stream-wide gate so a grant rotation cannot
            // replace a generation that another policy is still using. Same-
            // policy retries serialize too, then reuse the durable request.
            releaseMain = await reserveTail(mainTails, workerId, turnSignal)
          }
          const owner: PickerWorkerOwner = {
            kind: "omp_picker",
            provider_id: providerId,
            session_id: workerSessionId,
            agent: lane,
            model: model.id,
          }
          if (oneShotSide) {
            disposableLane = { session, workerId, owner }
            // A live side worker at the start of a new provider instance is a
            // one-shot generation whose prior host died before its finally
            // cleanup. Fence it before admission, including idle residue, so an
            // abandoned busy request cannot turn every later side request into
            // a persistent 409.
            const residue = await runtime.workerSnapshot(workerId, options.home)
            const sameOwner =
              residue?.owner?.kind === owner.kind &&
              residue.owner.provider_id === owner.provider_id &&
              residue.owner.session_id === owner.session_id &&
              residue.owner.agent === owner.agent &&
              residue.owner.model === owner.model
            if (residue && sameOwner) {
              session.retainWorker(workerId, residue.generation)
              await session.releaseWorker(workerId, residue.generation)
            }
          }
          const effort = toClaudeEffort(streamOptions?.reasoning, streamOptions?.disableReasoning)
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
            owner,
            latest: parsed.latest,
            bootstrap: parsed.bootstrap,
            transcript: parsed.transcript,
            prefixHash: parsed.prefixHash,
            signal: turnSignal,
            // Apply the selected thinking effort to the live worker just before
            // the turn is delivered. Claude Code holds effort as session state, so
            // setEffort is a no-op when it already matches.
            ...(effort
              ? {
                  prepare: async (generation, turnSignal) => {
                    await ensureEffort(workerId, effort, generation, turnSignal)
                  },
                }
              : {}),
          })
          // omp gives one-shot side requests (for example /btw and handoff
          // generation) a unique `:side:` session id. Serialize those requests
          // through one reusable state slot per parent conversation, while still
          // fresh-starting and stopping each exact Claude generation. This bounds
          // both live workers and OpenClaude runtime metadata.
          if (oneShotSide) {
            disposableWorker = { session, workerId, generation: turn.generation }
          }
          emitter.progress(turn.record)
          const lease = session.acquire(turn)
          onAbort = () => {
            lease.detach(true, turnSignal.reason)
            if (!settled) {
              settled = true
              stopPolling?.()
              emitter.error(turnSignal.reason ?? new DOMException("aborted", "AbortError"), true)
            }
          }
          if (turnSignal.aborted) {
            onAbort()
            return
          }
          turnSignal.addEventListener("abort", onAbort, { once: true })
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
            if (!turnSignal.aborted) lease.detach(false)
          }
        } catch (error) {
          if (!settled) {
            settled = true
            stopPolling?.()
            emitter.error(error, turnSignal.aborted)
          }
        } finally {
          if (onAbort) turnSignal.removeEventListener("abort", onAbort)
          if (disposableWorker) {
            await disposableWorker.session
              .releaseWorker(disposableWorker.workerId, disposableWorker.generation)
              .catch(() => undefined)
          } else if (disposableLane) {
            const latest = await runtime
              .workerSnapshot(disposableLane.workerId, options.home)
              .catch(() => undefined)
            const sameOwner =
              latest?.owner?.kind === disposableLane.owner.kind &&
              latest.owner.provider_id === disposableLane.owner.provider_id &&
              latest.owner.session_id === disposableLane.owner.session_id &&
              latest.owner.agent === disposableLane.owner.agent &&
              latest.owner.model === disposableLane.owner.model
            if (latest && sameOwner) {
              await disposableLane.session
                .releaseWorker(disposableLane.workerId, latest.generation)
                .catch(() => undefined)
            }
          }
          releaseOneShotSide?.()
          releaseMain?.()
        }
      })(),
    )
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
            thinking: {
              mode: "effort",
              efforts: PICKER_EFFORTS,
              defaultLevel: "high",
              requiresEffort: true,
            },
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
    close(): Promise<void> {
      closed = true
      lifecycle.abort(new DOMException("OpenClaude omp provider closed", "AbortError"))
      if (closing) return closing
      const operation = (async () => {
        // A stream may still be discovering/adopting crash residue before its
        // picker admission is registered. Await every wrapper before closing
        // sessions so no generation can be retained after close has passed it.
        await Promise.allSettled([...streamTasks])
        const results = await Promise.allSettled([
          ...[...sessions.values()].map((session) => session.close()),
          advisors.close(),
        ])
        const failures = results
          .filter((result): result is PromiseRejectedResult => result.status === "rejected")
          .map((result) => result.reason)
        if (failures.length) {
          throw new AggregateError(failures, "failed to close OpenClaude omp workers")
        }
        sessions.clear()
        primedAdvisors.clear()
      })()
      closing = operation
      void operation.catch(() => {
        if (closing === operation) closing = undefined
      })
      return operation
    },
  }
}
