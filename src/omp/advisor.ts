import { randomUUID } from "node:crypto"
import {
  defaultPickerRuntime,
  digest,
  finalText,
  PickerError,
  type PickerRuntime,
  type PickerUsage,
  stopOwnedWorkerGenerations,
  stopWorkerGenerationWithRetry,
  terminal,
  usageFrom,
} from "../picker/core.js"
import type { PickerWorkerOwner, WorkerSnapshot } from "../types.js"
import type { PiContext, PiMessage } from "./pi-types.js"

export type AdvisorSeverity = "nit" | "concern" | "blocker"

const ADVISOR_CLAUDE_TOOLS = {
  read: "Read",
  grep: "Grep",
  glob: "Glob",
} as const

export type AdvisorDecision =
  | { kind: "silent" }
  | { kind: "advise"; note: string; severity?: AdvisorSeverity }

const STOCK_ADVISOR_MARKERS = [
  "You bring a different angle, advocating for the user and for code quality & robustness.",
  "You shadow the main agent as a peer programmer:",
  "<workflow>",
  "<communication>",
] as const

/** OMP advisors carry both the stock advisor policy and the `advise` tool grant. */
export function isAdvisorContext(context: PiContext): boolean {
  const hasAdviseTool =
    Array.isArray(context.tools) &&
    context.tools.some(
      (tool) =>
        Boolean(tool) && typeof tool === "object" && (tool as { name?: unknown }).name === "advise",
    )
  const hasStockPolicy =
    Array.isArray(context.systemPrompt) &&
    context.systemPrompt.some(
      (block) =>
        typeof block === "string" &&
        STOCK_ADVISOR_MARKERS.every((marker) => block.includes(marker)),
    )
  return hasAdviseTool && hasStockPolicy
}

/**
 * Translate omp's read-only advisor grant into Claude Code's built-in tool
 * names. Unknown tools fail closed: treating an omp tool as a similarly named
 * Claude tool would silently broaden or change its permission semantics.
 */
export function advisorClaudeTools(context: PiContext): string[] {
  const names = (Array.isArray(context.tools) ? context.tools : [])
    .map((tool) =>
      tool && typeof tool === "object" && typeof (tool as { name?: unknown }).name === "string"
        ? (tool as { name: string }).name
        : undefined,
    )
    .filter((name): name is string => Boolean(name))
  const unsupported = [...new Set(names)].filter(
    (name) => name !== "advise" && !Object.hasOwn(ADVISOR_CLAUDE_TOOLS, name),
  )
  if (unsupported.length) {
    throw new PickerError(
      `OpenClaude advisors support only omp's advise/read/grep/glob tools; unsupported grant: ${unsupported.join(", ")}`,
      409,
      "unsupported_advisor_tools",
    )
  }
  return (Object.keys(ADVISOR_CLAUDE_TOOLS) as Array<keyof typeof ADVISOR_CLAUDE_TOOLS>)
    .filter((name) => names.includes(name))
    .map((name) => ADVISOR_CLAUDE_TOOLS[name])
}

/**
 * After the synthesized `advise` call executes, the advisor Agent appends its
 * tool result and re-invokes the model. That continuation ends with a
 * toolResult message; the adapter ends it silently without a Claude turn.
 */
export function isAdvisorContinuation(context: PiContext): boolean {
  const messages = Array.isArray(context.messages) ? context.messages : []
  const latest = messages.at(-1)
  return latest?.role === "toolResult" && latest.toolName === "advise"
}

function messageText(content: PiMessage["content"]): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const part of content) {
    if (!part || typeof part !== "object" || (part as { type?: unknown }).type !== "text") continue
    const text = (part as { text?: unknown }).text
    if (typeof text === "string") parts.push(text)
  }
  return parts.join("\n")
}

const CLAUDE_ADVISOR_WORKFLOW = `<workflow>
You receive the agent's transcript incrementally, including their thoughts.
Use only the read-only tools available in this Claude worker to verify suspicions.
Keep exploration lean:
- 2–3 tool calls per review/update.
- Exception: critical bugs may need deeper verification before raising a blocker.
</workflow>`

function adaptAdvisorSystemBlock(block: string): string {
  if (!STOCK_ADVISOR_MARKERS.every((marker) => block.includes(marker))) return block
  return block
    .replace(/<workflow>[\s\S]*?<\/workflow>/, CLAUDE_ADVISOR_WORKFLOW)
    .replace(
      /^- You call `advise` to surface your commentary to the driving agent; at most one `advise` per update\.$/m,
      "- Surface at most one advisory note per update using the response format below.",
    )
}

function advisorStandingInstructions(context: PiContext): string[] {
  return (Array.isArray(context.systemPrompt) ? context.systemPrompt : [])
    .filter((block): block is string => typeof block === "string" && Boolean(block.trim()))
    .map((block) => adaptAdvisorSystemBlock(block.trim()))
}

/** Stable policy identity used to prevent stale WATCHDOG instructions from sharing a session. */
export function advisorInstructionKey(context: PiContext): string {
  return digest(advisorStandingInstructions(context).join("\n\n"), 24)
}

/** Build the review prompt from the newest user batch (the session-history delta). */
export function buildAdvisorPrompt(
  context: PiContext,
  includeStandingInstructions = true,
): string | undefined {
  const messages = Array.isArray(context.messages) ? context.messages : []
  const latest = [...messages].reverse().find((message) => message.role === "user")
  const batch = latest ? messageText(latest.content).trim() : ""
  if (!batch) return undefined
  // Preserve omp's full advisor policy and surgically replace only its tool
  // workflow. WATCHDOG/shared/specialized blocks remain byte-for-byte intact.
  const standingInstructions = includeStandingInstructions
    ? advisorStandingInstructions(context)
    : []
  return [
    "You are a watchful advisor silently observing another AI coding agent as it works. Review the recent session activity below and decide whether to interject.",
    ...(standingInstructions.length
      ? [
          "",
          "Standing instructions supplied by the omp advisor configuration:",
          standingInstructions.join("\n\n"),
          "",
          "OpenClaude adapter constraint: do not call omp's advise/read/grep/glob tools. Use only the Claude tools granted to this worker and return plain text in the response format below.",
        ]
      : []),
    "",
    "Recent activity to review:",
    batch,
    "",
    "If you have exactly one specific, concrete, actionable note worth interrupting the agent for, reply with a single line: a severity tag [nit], [concern], or [blocker] followed by the note, and nothing else. Keep it terse. If nothing is worth flagging, reply with exactly: NO_ADVICE",
  ].join("\n")
}

/** Parse Claude's review reply into a silent turn or one advice note. */
export function parseAdvisorReply(reply: string): AdvisorDecision {
  const text = reply.trim()
  if (!text || /^no[_\s-]?advice\.?$/i.test(text)) return { kind: "silent" }
  const match = text.match(/^\[?(nit|concern|blocker)\]?[:.\s-]+([\s\S]+)$/i)
  const severity = match ? (match[1]?.toLowerCase() as AdvisorSeverity) : undefined
  const note = (match ? (match[2] ?? "") : text).trim()
  if (!note) return { kind: "silent" }
  return { kind: "advise", note, ...(severity ? { severity } : {}) }
}

export interface AdvisorTurnResult {
  text: string
  usage?: PickerUsage
}

export interface AdvisorWorkerLease {
  generation: string
  freshSession: boolean
}

export interface AdvisorWorkersOptions {
  waitSeconds: number
  home?: string
  runtime?: PickerRuntime
}

function sameOwner(current: PickerWorkerOwner | undefined, owner: PickerWorkerOwner): boolean {
  if (!current) return false
  return (
    current.kind === owner.kind &&
    current.provider_id === owner.provider_id &&
    current.session_id === owner.session_id &&
    current.agent === owner.agent &&
    current.model === owner.model
  )
}

function sameToolPolicy(snapshot: WorkerSnapshot, model: string, tools: string[]): boolean {
  const actual = [...(snapshot.launch?.tools ?? [])].sort()
  const expected = [...tools].sort()
  return (
    snapshot.launch?.model === model &&
    snapshot.launch?.permission_mode === "plan" &&
    JSON.stringify(actual) === JSON.stringify(expected) &&
    snapshot.launch?.strict_mcp_config === true &&
    Array.isArray(snapshot.launch?.setting_sources) &&
    snapshot.launch.setting_sources.length === 0 &&
    snapshot.launch.disable_auto_memory === true
  )
}

/**
 * Persistent, generation-fenced worker pool for advisor turns. Each advisor
 * (keyed by its stable provider session id) gets a dedicated read-only worker.
 * Advisor turns are independent reviews with no shared transcript cursor, so
 * this bypasses the picker admission engine and sends each turn directly.
 */
export class AdvisorWorkers {
  private readonly runtime: PickerRuntime
  private readonly owned = new Map<string, string>()
  private readonly policyByWorker = new Map<string, string>()
  private readonly inflight = new Set<Promise<unknown>>()
  private readonly lifecycle = new AbortController()
  private closed = false
  private closing: Promise<void> | undefined

  constructor(private readonly options: AdvisorWorkersOptions) {
    this.runtime = options.runtime ?? defaultPickerRuntime
  }

  private get home(): string | undefined {
    return this.options.home
  }

  private async stopExact(
    workerId: string,
    generation: string,
  ): Promise<WorkerSnapshot | undefined> {
    const stopped = await stopWorkerGenerationWithRetry(() =>
      this.runtime.stopWorker(workerId, this.home, generation),
    )
    if (!stopped) {
      const latest = await this.runtime.workerSnapshot(workerId, this.home)
      if (latest) {
        throw new PickerError(
          `advisor worker ${workerId} changed before generation ${generation} could be stopped`,
          503,
          "worker_unavailable",
        )
      }
      return undefined
    }
    if (this.owned.get(workerId) === generation) {
      this.owned.delete(workerId)
      this.policyByWorker.delete(workerId)
    }
    return stopped
  }

  ensureWorker(
    workerId: string,
    model: string,
    owner: PickerWorkerOwner,
    cwd: string,
    tools: string[],
    policyKey: string,
    signal: AbortSignal,
  ): Promise<AdvisorWorkerLease> {
    if (this.closed) {
      return Promise.reject(
        new PickerError("OpenClaude advisor is shutting down", 503, "broker_closed"),
      )
    }
    const operation = this.ensureWorkerInner(
      workerId,
      model,
      owner,
      cwd,
      tools,
      policyKey,
      AbortSignal.any([signal, this.lifecycle.signal]),
    )
    this.trackInflight(operation)
    return operation
  }

  private async ensureWorkerInner(
    workerId: string,
    model: string,
    owner: PickerWorkerOwner,
    cwd: string,
    tools: string[],
    policyKey: string,
    signal: AbortSignal,
  ): Promise<AdvisorWorkerLease> {
    if (this.closed) {
      throw new PickerError("OpenClaude advisor is shutting down", 503, "broker_closed")
    }
    let snapshot = await this.runtime.workerSnapshot(workerId, this.home)
    const hadSnapshot = Boolean(snapshot)
    if (snapshot && !sameOwner(snapshot.owner, owner)) {
      throw new PickerError(
        `worker ${workerId} is owned by a different advisor conversation`,
        409,
        "worker_owner_mismatch",
      )
    }
    if (snapshot) this.owned.set(workerId, snapshot.generation)
    let expectedPreviousGeneration: string | null = snapshot?.generation ?? null
    let freshLaunch = false
    if (
      snapshot &&
      (this.owned.get(workerId) !== snapshot.generation ||
        this.policyByWorker.get(workerId) !== policyKey ||
        !sameToolPolicy(snapshot, model, tools))
    ) {
      const stopped = await this.stopExact(workerId, snapshot.generation)
      expectedPreviousGeneration = stopped?.generation ?? null
      snapshot = undefined
      freshLaunch = true
    }
    // Advisor turns are serialized, so a worker that is still busy at the start
    // of a turn is holding a request abandoned by an aborted prior turn. Fence
    // it and relaunch (resume keeps Claude's session) so this turn is not 409'd.
    if (
      snapshot?.online &&
      (snapshot.active_request_id ||
        snapshot.phase === "busy" ||
        snapshot.phase === "waiting_permission")
    ) {
      const stopped = await this.stopExact(workerId, snapshot.generation)
      expectedPreviousGeneration = stopped?.generation ?? null
      snapshot = undefined
    }
    if (snapshot?.online) {
      this.track(workerId, snapshot.generation, policyKey)
      if (this.closed) {
        await this.stopExact(workerId, snapshot.generation)
        throw new PickerError("OpenClaude advisor is shutting down", 503, "broker_closed")
      }
      return { generation: snapshot.generation, freshSession: false }
    }
    const worker = await this.runtime.startWorker({
      id: workerId,
      cwd,
      worktreeMode: "current",
      model,
      // This is a headless, read-only reviewer. `--tools` constrains Claude's
      // built-ins, plan mode rejects mutations, and strict MCP loading leaves
      // only the OpenClaude reply channel available.
      permissionMode: "plan",
      tools,
      strictMcpConfig: true,
      settingSources: [],
      disableAutoMemory: true,
      resume: !freshLaunch,
      // A same-policy advisor whose Channel died may still own a live tmux.
      // Manager resume-without-replace intentionally refuses that shape, so
      // exact-restart any retained non-starting generation.
      replace: freshLaunch || Boolean(snapshot && snapshot.phase !== "starting"),
      acceptDevelopmentChannelRisk: true,
      acceptWorkspaceTrust: true,
      signal,
      owner,
      expectedPreviousGeneration,
      ...(this.home ? { home: this.home } : {}),
    })
    // Retain the exact generation before validation so close() can contain an
    // offline/partially-started worker or retry a failed initial cleanup.
    this.track(workerId, worker.generation, policyKey)
    if (!worker.online) {
      throw new PickerError(
        `Claude advisor worker ${workerId} did not come online`,
        503,
        "worker_offline",
      )
    }
    // A worker launched during shutdown must not be left running.
    if (this.closed) {
      await this.stopExact(workerId, worker.generation)
      throw new PickerError("OpenClaude advisor is shutting down", 503, "broker_closed")
    }
    return { generation: worker.generation, freshSession: !hadSnapshot || freshLaunch }
  }

  async runTurn(
    workerId: string,
    generation: string,
    prompt: string,
    signal: AbortSignal,
    onAdmitted?: () => void,
  ): Promise<AdvisorTurnResult> {
    if (this.closed) {
      throw new PickerError("OpenClaude advisor is shutting down", 503, "broker_closed")
    }
    const operation = this.runTurnInner(
      workerId,
      generation,
      prompt,
      AbortSignal.any([signal, this.lifecycle.signal]),
      onAdmitted,
    )
    this.trackInflight(operation)
    return operation
  }

  private async runTurnInner(
    workerId: string,
    generation: string,
    prompt: string,
    signal: AbortSignal,
    onAdmitted?: () => void,
  ): Promise<AdvisorTurnResult> {
    const requestId = `adv-${randomUUID()}`
    try {
      const record = await this.runtime.sendMessage(workerId, prompt, {
        requestId,
        ...(this.home ? { home: this.home } : {}),
        signal,
        expectedGeneration: generation,
      })
      onAdmitted?.()
      const final = terminal(record)
        ? record
        : await this.runtime.waitForRequest(workerId, requestId, {
            timeoutMs: this.options.waitSeconds * 1_000,
            ...(this.home ? { home: this.home } : {}),
            signal,
            expectedGeneration: generation,
          })
      if (!terminal(final)) {
        throw new PickerError(
          `Claude advisor did not reply within ${this.options.waitSeconds} seconds`,
          504,
          "turn_timeout",
        )
      }
      const text = finalText(final)
      if (signal.aborted) throw signal.reason ?? new DOMException("aborted", "AbortError")
      const snapshot = await this.runtime.workerSnapshot(workerId, this.home)
      if (signal.aborted) throw signal.reason ?? new DOMException("aborted", "AbortError")
      const usage = snapshot?.generation === generation ? usageFrom(snapshot) : undefined
      return { text, ...(usage ? { usage } : {}) }
    } catch (error) {
      // A cancelled, timed-out, or failed advisor turn must not leave its
      // read-only plan worker executing native tools after omp has abandoned
      // it. Fence only the generation that accepted this dispatch; a concurrent
      // replacement remains untouched. Cleanup failure cannot mask the turn's
      // original error, and close() retains the generation for a later retry.
      const pending = new Map([[workerId, generation]])
      await stopOwnedWorkerGenerations(pending, (id, expectedGeneration) =>
        this.runtime.stopWorker(id, this.home, expectedGeneration),
      ).catch(() => undefined)
      throw error
    }
  }

  private track(workerId: string, generation: string, policyKey: string): void {
    this.owned.set(workerId, generation)
    this.policyByWorker.set(workerId, policyKey)
  }

  private trackInflight(operation: Promise<unknown>): void {
    this.inflight.add(operation)
    void operation.then(
      () => this.inflight.delete(operation),
      () => this.inflight.delete(operation),
    )
  }

  close(): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true
    this.lifecycle.abort(new DOMException("OpenClaude advisor closed", "AbortError"))
    const operation = (async () => {
      await Promise.allSettled([...this.inflight])
      await stopOwnedWorkerGenerations(this.owned, (id, generation) =>
        this.runtime.stopWorker(id, this.home, generation),
      )
      this.policyByWorker.clear()
    })()
    this.closing = operation
    void operation.catch(() => {
      // Retain ownership and permit a later close() to retry persistent stop
      // failures. The manager's pending-shutdown fence remains the backstop.
      if (this.closing === operation) this.closing = undefined
    })
    return operation
  }
}
