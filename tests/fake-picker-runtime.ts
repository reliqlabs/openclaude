import { OpenClaudeHttpError } from "../src/client.js"
import { canonicalToolCallEntry } from "../src/omp/tool-protocol.js"
import type { PickerRuntime } from "../src/picker/core.js"
import {
  type HostToolCall,
  type HostToolChoice,
  type HostToolSpec,
  PROTOCOL_VERSION,
  type RequestRecord,
  type StartWorkerOptions,
  type WorkerSnapshot,
} from "../src/types.js"

export function snapshot(options: StartWorkerOptions): WorkerSnapshot {
  const now = new Date().toISOString()
  return {
    protocol_version: PROTOCOL_VERSION,
    generation: crypto.randomUUID(),
    id: options.id,
    phase: "idle",
    session_id: crypto.randomUUID(),
    tmux_session: `openclaude-${options.id}`,
    cwd: options.cwd,
    original_cwd: options.cwd,
    worktree: { mode: options.worktreeMode ?? "current" },
    created_at: now,
    updated_at: now,
    pending_permissions: [],
    ...(options.owner ? { owner: options.owner } : {}),
    launch: {
      ...(options.model ? { model: options.model } : {}),
      ...(options.permissionMode ? { permission_mode: options.permissionMode } : {}),
      ...(options.tools !== undefined ? { tools: [...options.tools] } : {}),
      ...(options.strictMcpConfig ? { strict_mcp_config: true } : {}),
      ...(options.settingSources !== undefined
        ? { setting_sources: [...options.settingSources] }
        : {}),
      ...(options.disableAutoMemory ? { disable_auto_memory: true } : {}),
    },
    online: true,
    status: {
      captured_at: now,
      model: { id: `claude-${options.model}`, display_name: String(options.model) },
      context_window: {
        current_usage: {
          input_tokens: 10,
          cache_read_input_tokens: 20,
          output_tokens: 5,
        },
      },
    },
    recent_events: [],
  }
}

export class FakePickerRuntime implements PickerRuntime {
  readonly workers = new Map<string, WorkerSnapshot>()
  readonly requests = new Map<string, RequestRecord>()
  readonly starts: StartWorkerOptions[] = []
  readonly sends: Array<{
    workerId: string
    text: string
    requestId: string
    expectedGeneration?: string
    hostTools?: HostToolSpec[]
    hostToolChoice?: HostToolChoice
  }> = []
  readonly stopAttempts: Array<{ id: string; expectedGeneration?: string }> = []
  outcome: "final" | "question" | "tool" | "corrupt_tool" | "rate_limit" | "pending" = "final"
  toolCall: HostToolCall | undefined
  rotateGenerationAfterReset = false
  sendConflict = false
  deferWait = false
  deferStart = false
  rotateBeforeSend = false
  private resolveDeferredWait: (() => void) | undefined
  private resolveDeferredStart: (() => void) | undefined

  async workerSnapshot(id: string): Promise<WorkerSnapshot | undefined> {
    return this.workers.get(id)
  }

  async startWorker(options: StartWorkerOptions): Promise<WorkerSnapshot> {
    this.starts.push(options)
    const previous = this.workers.get(options.id)
    if (
      options.expectedPreviousGeneration !== undefined &&
      (options.expectedPreviousGeneration === null
        ? previous !== undefined
        : previous?.generation !== options.expectedPreviousGeneration)
    ) {
      throw new Error(`Worker ${options.id} changed before start`)
    }
    const worker = snapshot(options)
    this.workers.set(options.id, worker)
    if (this.deferStart) {
      await new Promise<void>((resolve, reject) => {
        const finished = () => {
          options.signal?.removeEventListener("abort", aborted)
          this.resolveDeferredStart = undefined
          resolve()
        }
        const aborted = () => {
          options.signal?.removeEventListener("abort", aborted)
          this.resolveDeferredStart = undefined
          this.stopAttempts.push({ id: worker.id, expectedGeneration: worker.generation })
          worker.online = false
          worker.phase = "offline"
          reject(options.signal?.reason ?? new DOMException("aborted", "AbortError"))
        }
        this.resolveDeferredStart = finished
        options.signal?.addEventListener("abort", aborted, { once: true })
        if (options.signal?.aborted) aborted()
      })
    }
    return worker
  }

  completeDeferredStart(): void {
    const resolve = this.resolveDeferredStart
    if (!resolve) throw new Error("no deferred picker start is active")
    this.resolveDeferredStart = undefined
    resolve()
  }

  async sendMessage(
    workerId: string,
    text: string,
    options: {
      requestId?: string
      expectedGeneration?: string
      hostTools?: HostToolSpec[]
      hostToolChoice?: HostToolChoice
    } = {},
  ): Promise<RequestRecord> {
    const worker = this.workers.get(workerId)
    if (this.rotateBeforeSend && worker) {
      this.rotateBeforeSend = false
      worker.generation = crypto.randomUUID()
    }
    if (!worker || options.expectedGeneration !== worker.generation) {
      throw new Error(`OpenClaude worker ${workerId} was stopped or replaced during this operation`)
    }
    const requestId = options.requestId ?? crypto.randomUUID()
    if (this.sendConflict) {
      if (worker) {
        worker.active_request_id = "another-request"
        worker.phase = "busy"
      }
      throw new OpenClaudeHttpError("worker is busy", 409, {
        active_request_id: "another-request",
      })
    }
    if (this.requests.has(requestId)) {
      throw new OpenClaudeHttpError("request_id already exists", 409, {})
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
      ...(options.hostTools ? { host_tools: structuredClone(options.hostTools) } : {}),
      ...(options.hostToolChoice !== undefined
        ? { host_tool_choice: structuredClone(options.hostToolChoice) }
        : {}),
    }
    this.sends.push({
      workerId,
      text,
      requestId,
      ...(options.expectedGeneration ? { expectedGeneration: options.expectedGeneration } : {}),
      ...(options.hostTools ? { hostTools: structuredClone(options.hostTools) } : {}),
      ...(options.hostToolChoice !== undefined
        ? { hostToolChoice: structuredClone(options.hostToolChoice) }
        : {}),
    })
    this.requests.set(requestId, record)
    return record
  }

  async getRequest(
    workerId: string,
    requestId: string,
    options: { expectedGeneration?: string } = {},
  ): Promise<RequestRecord> {
    const worker = this.workers.get(workerId)
    if (!worker || options.expectedGeneration !== worker.generation) {
      throw new Error(`OpenClaude worker ${workerId} was stopped or replaced during this operation`)
    }
    const record = this.requests.get(requestId)
    if (!record) throw new OpenClaudeHttpError("not found", 404, {})
    return record
  }

  private complete(record: RequestRecord): RequestRecord {
    if (record.phase !== "sent") return record
    record.updated_at = new Date().toISOString()
    if (this.outcome === "rate_limit") {
      record.phase = "failed"
      record.error = "rate_limit"
      record.replies.push({
        kind: "error",
        text: "Claude session rate limit reached",
        created_at: record.updated_at,
      })
    } else if (this.outcome === "question") {
      record.phase = "needs_input"
      record.replies.push({
        kind: "question",
        text: "Which branch should I use?",
        created_at: record.updated_at,
      })
    } else if (this.outcome === "tool") {
      const toolCall = this.toolCall
      if (!toolCall) throw new Error("FakePickerRuntime.toolCall is required for a tool outcome")
      record.phase = "tool_call"
      record.replies.push({
        kind: "tool",
        text: canonicalToolCallEntry(toolCall),
        tool_call: structuredClone(toolCall),
        created_at: record.updated_at,
      })
    } else if (this.outcome === "corrupt_tool") {
      record.phase = "tool_call"
      record.replies.push({
        kind: "tool",
        text: "[corrupt tool reply]",
        created_at: record.updated_at,
      })
    } else {
      const handledText = record.text.replace(
        /\n\n<openclaude-omp-tool-bridge>[\s\S]*<\/openclaude-omp-tool-bridge>$/,
        "",
      )
      record.phase = "completed"
      record.replies.push({
        kind: "final",
        text: `Claude handled: ${handledText}`,
        created_at: record.updated_at,
      })
    }
    return record
  }

  async waitForRequest(
    workerId: string,
    requestId: string,
    options: {
      timeoutMs?: number
      pollMs?: number
      home?: string
      signal?: AbortSignal
      onProgress?: (record: RequestRecord) => void
      onBeforePoll?: () => void | Promise<void>
      onPoll?: (record: RequestRecord) => void | Promise<void>
      expectedGeneration?: string
    } = {},
  ): Promise<RequestRecord> {
    await options.onBeforePoll?.()
    const record = await this.getRequest(workerId, requestId, options)
    await options.onPoll?.(record)
    if (record.phase !== "sent") return record
    if (this.outcome === "pending") return record
    if (this.deferWait) {
      return await new Promise<RequestRecord>((resolve, reject) => {
        const onAbort = () => {
          this.resolveDeferredWait = undefined
          reject(new DOMException("aborted", "AbortError"))
        }
        options.signal?.addEventListener("abort", onAbort, { once: true })
        this.resolveDeferredWait = () => {
          options.signal?.removeEventListener("abort", onAbort)
          this.resolveDeferredWait = undefined
          resolve(this.complete(record))
        }
      })
    }
    return this.complete(record)
  }

  completeDeferredWait(): void {
    const resolve = this.resolveDeferredWait
    if (!resolve) throw new Error("no deferred picker wait is active")
    resolve()
  }

  async writePickerCursor(
    id: string,
    generation: string,
    cursor: NonNullable<WorkerSnapshot["picker_cursor"]>,
    expected: NonNullable<WorkerSnapshot["picker_cursor"]> | null,
  ): Promise<boolean> {
    const worker = this.workers.get(id)
    if (!worker || worker.generation !== generation) return false
    const current = worker.picker_cursor ?? null
    const same = (left: typeof current, right: typeof current) =>
      left === right ||
      Boolean(
        left &&
          right &&
          left.transcript_hash === right.transcript_hash &&
          left.last_request_id === right.last_request_id &&
          Boolean(left.reset_required) === Boolean(right.reset_required),
      )
    if (same(current, cursor)) return true
    if (!same(current, expected)) return false
    worker.picker_cursor = cursor
    if (cursor.reset_required && this.rotateGenerationAfterReset) {
      worker.generation = crypto.randomUUID()
      delete worker.picker_cursor
    }
    return true
  }

  async stopWorker(
    id: string,
    _home?: string,
    expectedGeneration?: string,
  ): Promise<WorkerSnapshot | undefined> {
    this.stopAttempts.push({ id, ...(expectedGeneration ? { expectedGeneration } : {}) })
    const worker = this.workers.get(id)
    if (!worker) return undefined
    if (expectedGeneration && worker.generation !== expectedGeneration) return undefined
    worker.online = false
    worker.phase = "offline"
    return worker
  }
}
