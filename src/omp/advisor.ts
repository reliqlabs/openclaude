import { randomUUID } from "node:crypto"
import {
  defaultPickerRuntime,
  finalText,
  PickerError,
  type PickerRuntime,
  type PickerUsage,
  terminal,
  usageFrom,
} from "../picker/core.js"
import type { PickerWorkerOwner } from "../types.js"
import type { PiContext, PiMessage } from "./pi-types.js"

export type AdvisorSeverity = "nit" | "concern" | "blocker"

export type AdvisorDecision =
  | { kind: "silent" }
  | { kind: "advise"; note: string; severity?: AdvisorSeverity }

/** The advisor grants an `advise` tool; its presence marks an advisor turn. */
export function isAdvisorContext(context: PiContext): boolean {
  return (
    Array.isArray(context.tools) &&
    context.tools.some(
      (tool) =>
        Boolean(tool) && typeof tool === "object" && (tool as { name?: unknown }).name === "advise",
    )
  )
}

/**
 * After the synthesized `advise` call executes, the advisor Agent appends its
 * tool result and re-invokes the model. That continuation ends with a
 * toolResult message; the adapter ends it silently without a Claude turn.
 */
export function isAdvisorContinuation(context: PiContext): boolean {
  const messages = Array.isArray(context.messages) ? context.messages : []
  return messages.at(-1)?.role === "toolResult"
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

/** Build the review prompt from the newest user batch (the session-history delta). */
export function buildAdvisorPrompt(context: PiContext): string | undefined {
  const messages = Array.isArray(context.messages) ? context.messages : []
  const latest = [...messages].reverse().find((message) => message.role === "user")
  const batch = latest ? messageText(latest.content).trim() : ""
  if (!batch) return undefined
  return [
    "You are a watchful advisor silently observing another AI coding agent as it works. Review the recent session activity below and decide whether to interject.",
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

export interface AdvisorWorkersOptions {
  waitSeconds: number
  home?: string
  runtime?: PickerRuntime
}

function sameOwner(current: PickerWorkerOwner | undefined, owner: PickerWorkerOwner): boolean {
  return (
    !current ||
    (current.kind === owner.kind &&
      current.provider_id === owner.provider_id &&
      current.session_id === owner.session_id &&
      current.agent === owner.agent &&
      current.model === owner.model)
  )
}

/**
 * Persistent, generation-fenced worker pool for advisor turns. Each advisor
 * (keyed by its stable provider session id) gets a dedicated bypass worker.
 * Advisor turns are independent reviews with no shared transcript cursor, so
 * this bypasses the picker admission engine and sends each turn directly.
 */
export class AdvisorWorkers {
  private readonly runtime: PickerRuntime
  private readonly owned = new Map<string, string>()
  private closed = false

  constructor(private readonly options: AdvisorWorkersOptions) {
    this.runtime = options.runtime ?? defaultPickerRuntime
  }

  private get home(): string | undefined {
    return this.options.home
  }

  async ensureWorker(
    workerId: string,
    model: string,
    owner: PickerWorkerOwner,
    cwd: string,
  ): Promise<string> {
    if (this.closed)
      throw new PickerError("OpenClaude advisor is shutting down", 503, "broker_closed")
    let snapshot = await this.runtime.workerSnapshot(workerId, this.home)
    if (snapshot && !sameOwner(snapshot.owner, owner)) {
      throw new PickerError(
        `worker ${workerId} is owned by a different advisor conversation`,
        409,
        "worker_owner_mismatch",
      )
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
      await this.runtime.stopWorker(workerId, this.home, snapshot.generation)
      snapshot = undefined
    }
    if (snapshot?.online) {
      this.track(workerId, snapshot.generation)
      return snapshot.generation
    }
    const worker = await this.runtime.startWorker({
      id: workerId,
      cwd,
      worktreeMode: "current",
      model,
      permissionMode: "bypass",
      resume: true,
      replace: false,
      acceptDevelopmentChannelRisk: true,
      owner,
      ...(this.home ? { home: this.home } : {}),
    })
    if (!worker.online) {
      throw new PickerError(
        `Claude advisor worker ${workerId} did not come online`,
        503,
        "worker_offline",
      )
    }
    this.track(workerId, worker.generation)
    // A worker launched during shutdown must not be left running.
    if (this.closed) {
      await this.runtime.stopWorker(workerId, this.home, worker.generation)
      throw new PickerError("OpenClaude advisor is shutting down", 503, "broker_closed")
    }
    return worker.generation
  }

  async runTurn(
    workerId: string,
    generation: string,
    prompt: string,
    signal: AbortSignal,
  ): Promise<AdvisorTurnResult> {
    const requestId = `adv-${randomUUID()}`
    const record = await this.runtime.sendMessage(workerId, prompt, {
      requestId,
      ...(this.home ? { home: this.home } : {}),
      signal,
      expectedGeneration: generation,
    })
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
    const snapshot = await this.runtime.workerSnapshot(workerId, this.home)
    const usage = usageFrom(snapshot)
    return { text, ...(usage ? { usage } : {}) }
  }

  private track(workerId: string, generation: string): void {
    this.owned.set(workerId, generation)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const owned = [...this.owned]
    this.owned.clear()
    await Promise.allSettled(
      owned.map(([id, generation]) => this.runtime.stopWorker(id, this.home, generation)),
    )
  }
}
