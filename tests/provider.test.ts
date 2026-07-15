import { afterEach, describe, expect, test } from "bun:test"
import { OpenClaudeHttpError } from "../src/client.js"
import {
  createPickerBroker,
  extractPickerTurn,
  type PickerBroker,
  type PickerRuntime,
  pickerProviderConfig,
  pickerRequestId,
  pickerWorkerId,
} from "../src/opencode/provider.js"
import {
  PROTOCOL_VERSION,
  type RequestRecord,
  type StartWorkerOptions,
  type WorkerSnapshot,
} from "../src/types.js"

const brokers: PickerBroker[] = []
afterEach(async () => {
  await Promise.all(brokers.splice(0).map((broker) => broker.close()))
})

function snapshot(options: StartWorkerOptions): WorkerSnapshot {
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

class FakeRuntime implements PickerRuntime {
  readonly workers = new Map<string, WorkerSnapshot>()
  readonly requests = new Map<string, RequestRecord>()
  readonly starts: StartWorkerOptions[] = []
  readonly sends: Array<{
    workerId: string
    text: string
    requestId: string
    expectedGeneration?: string
  }> = []
  readonly stopAttempts: Array<{ id: string; expectedGeneration?: string }> = []
  outcome: "final" | "question" | "rate_limit" | "pending" = "final"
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
      await new Promise<void>((resolve) => {
        this.resolveDeferredStart = resolve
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
    options: { requestId?: string; expectedGeneration?: string } = {},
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
    }
    this.sends.push({
      workerId,
      text,
      requestId,
      ...(options.expectedGeneration ? { expectedGeneration: options.expectedGeneration } : {}),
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
    } else {
      record.phase = "completed"
      record.replies.push({
        kind: "final",
        text: `Claude handled: ${record.text}`,
        created_at: record.updated_at,
      })
    }
    return record
  }

  async waitForRequest(
    workerId: string,
    requestId: string,
    options: { signal?: AbortSignal; expectedGeneration?: string } = {},
  ): Promise<RequestRecord> {
    const record = await this.getRequest(workerId, requestId, options)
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

function makeBroker(runtime: FakeRuntime, cancelGraceMs?: number): PickerBroker {
  const broker = createPickerBroker({
    directory: "/repo",
    worktreeMode: "current",
    permissionMode: "bypass",
    acceptDevelopmentChannelRisk: true,
    waitSeconds: 5,
    runtime,
    ...(cancelGraceMs !== undefined ? { cancelGraceMs } : {}),
  })
  brokers.push(broker)
  return broker
}

function headers(
  broker: PickerBroker,
  values: { session?: string; message?: string; agent?: string } = {},
): Record<string, string> {
  return {
    authorization: `Bearer ${broker.token}`,
    "content-type": "application/json",
    "x-openclaude-session-id": values.session ?? "ses-main",
    "x-openclaude-message-id": values.message ?? "msg-main",
    "x-openclaude-agent": values.agent ?? "build",
  }
}

function body(prompt: string, stream = false): string {
  return JSON.stringify({
    model: "sonnet",
    stream,
    messages: [
      { role: "system", content: "Follow the OpenCode project instructions" },
      { role: "user", content: prompt },
    ],
  })
}

describe("OpenClaude picker provider", () => {
  test("extracts the newest user turn and bootstraps an existing transcript once", () => {
    const turn = extractPickerTurn([
      { role: "system", content: "system" },
      { role: "user", content: "First" },
      { role: "assistant", content: "Earlier answer" },
      { role: "user", content: [{ type: "text", text: "Follow up" }] },
    ])
    expect(turn.latest).toBe("Follow up")
    expect(turn.bootstrap).toContain("OpenCode system instruction: system")
    expect(turn.bootstrap).toContain("User: First")
    expect(turn.bootstrap).toContain("Assistant: Earlier answer")
    expect(() =>
      extractPickerTurn([
        { role: "user", content: "Inspect this" },
        { role: "tool", content: "result" },
      ]),
    ).toThrow("newest OpenCode message must be a user turn")
    expect(() =>
      extractPickerTurn([
        { role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] },
      ]),
    ).toThrow("text turns only")
  })

  test("derives stable isolated worker and request ids", () => {
    expect(pickerWorkerId("/repo", "session-a", "sonnet", "build")).toBe(
      pickerWorkerId("/repo", "session-a", "sonnet", "build"),
    )
    expect(pickerWorkerId("/repo", "session-a", "sonnet", "build")).not.toBe(
      pickerWorkerId("/repo", "session-a", "sonnet", "title"),
    )
    expect(pickerRequestId("session-a", "sonnet", "message-a", "hello")).not.toBe(
      pickerRequestId("session-a", "sonnet", "message-a", "changed"),
    )
    expect(pickerWorkerId("/repo", "../../escape", "sonnet")).toMatch(
      /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/,
    )
  })

  test("authenticates, starts a dedicated bypass worker, and deduplicates retries", async () => {
    const runtime = new FakeRuntime()
    const broker = makeBroker(runtime)
    const unauthorized = await fetch(`${broker.baseUrl}/v1/chat/completions`, {
      method: "POST",
      body: body("Do work"),
    })
    expect(unauthorized.status).toBe(401)
    expect(runtime.starts).toHaveLength(0)

    const request = () =>
      fetch(`${broker.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: headers(broker),
        body: body("Do work"),
      })
    const first = await request()
    expect(first.status).toBe(200)
    expect(await first.json()).toMatchObject({
      model: "sonnet",
      choices: [
        {
          message: {
            role: "assistant",
            content: expect.stringContaining("Follow the OpenCode project instructions"),
          },
        },
      ],
      usage: { prompt_tokens: 30, completion_tokens: 5, total_tokens: 35 },
    })
    expect(runtime.starts).toHaveLength(1)
    expect(runtime.starts[0]).toMatchObject({
      cwd: "/repo",
      worktreeMode: "current",
      model: "sonnet",
      permissionMode: "bypass",
      owner: {
        kind: "opencode_picker",
        session_id: "ses-main",
        agent: "build",
        model: "sonnet",
      },
    })
    expect(runtime.sends).toHaveLength(1)

    const retry = await request()
    expect(retry.status).toBe(200)
    expect(runtime.starts).toHaveLength(1)
    expect(runtime.sends).toHaveLength(1)
  })

  test("does not stop the legitimate active turn when a competing admission is busy", async () => {
    const runtime = new FakeRuntime()
    runtime.sendConflict = true
    const broker = makeBroker(runtime)
    const conflict = await fetch(`${broker.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: headers(broker, { message: "competing-turn" }),
      body: body("Competing work"),
    })

    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ error: { code: "worker_busy" } })
    expect(runtime.stopAttempts).toHaveLength(0)
    expect([...runtime.workers.values()][0]).toMatchObject({
      online: true,
      active_request_id: "another-request",
    })
  })

  test("rejects every non-build agent and returns a valid SSE final response", async () => {
    const runtime = new FakeRuntime()
    const broker = makeBroker(runtime)
    const auxiliary = await fetch(`${broker.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: headers(broker, { agent: "title", message: "title-call" }),
      body: body("Name this session", true),
    })
    expect(auxiliary.status).toBe(409)
    expect(await auxiliary.json()).toMatchObject({
      error: { code: "unsupported_agent", message: expect.stringContaining("build agent") },
    })
    expect(runtime.starts).toHaveLength(0)

    for (const agent of ["plan", "custom-reviewer"]) {
      const unsupported = await fetch(`${broker.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: headers(broker, { agent, message: `${agent}-call` }),
        body: body("Restricted work"),
      })
      expect(unsupported.status).toBe(409)
      expect(await unsupported.json()).toMatchObject({ error: { code: "unsupported_agent" } })
    }

    const response = await fetch(`${broker.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: headers(broker, { agent: "build", message: "main-call" }),
      body: body("Main work", true),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    const stream = await response.text()
    expect(stream).toContain('"role":"assistant"')
    expect(stream).toContain("Claude handled:")
    expect(stream).toContain("Main work")
    expect(stream).toContain('"finish_reason":"stop"')
    expect(stream.match(/data: \[DONE\]/g)).toHaveLength(1)
    expect(runtime.starts).toHaveLength(1)
    expect(runtime.starts[0]?.owner).toMatchObject({ agent: "build" })
  })

  test("stops broker-owned picker workers on shutdown with generation fencing", async () => {
    const runtime = new FakeRuntime()
    const broker = makeBroker(runtime)
    const response = await fetch(`${broker.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: headers(broker),
      body: body("Do work"),
    })
    expect(response.status).toBe(200)
    const worker = [...runtime.workers.values()][0]
    if (!worker) throw new Error("expected picker worker")
    expect(worker?.online).toBe(true)

    await broker.close()
    expect(runtime.stopAttempts).toContainEqual({
      id: worker.id,
      expectedGeneration: worker.generation,
    })
    expect(worker?.online).toBe(false)
  })

  test("close waits for an in-flight admission and stops a worker launched during shutdown", async () => {
    const runtime = new FakeRuntime()
    runtime.deferStart = true
    const broker = makeBroker(runtime)
    const request = fetch(`${broker.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: headers(broker, { message: "closing-admission" }),
      body: body("Do not leave this bypass worker running"),
    }).catch(() => undefined)

    for (let attempt = 0; attempt < 100 && runtime.workers.size === 0; attempt++) {
      await Bun.sleep(5)
    }
    const worker = [...runtime.workers.values()][0]
    if (!worker) throw new Error("expected a launched picker worker")

    const closing = broker.close()
    runtime.completeDeferredStart()
    await closing
    await request

    expect(runtime.stopAttempts).toContainEqual({
      id: worker.id,
      expectedGeneration: worker.generation,
    })
    expect(worker.online).toBe(false)
  })

  test("a cancelled stream detaches without breaking an overlapping retry", async () => {
    const runtime = new FakeRuntime()
    runtime.deferWait = true
    const broker = makeBroker(runtime)
    const request = (signal?: AbortSignal) =>
      fetch(`${broker.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: headers(broker, { message: "retryable-stream" }),
        body: body("Long shared turn", true),
        ...(signal ? { signal } : {}),
      })

    const cancelled = new AbortController()
    const first = await request(cancelled.signal)
    const firstReader = first.body?.getReader()
    if (!firstReader) throw new Error("expected a streaming response body")
    expect((await firstReader.read()).done).toBe(false)
    cancelled.abort("connection replaced")
    await firstReader.cancel("connection replaced").catch(() => undefined)

    const retry = await request()
    expect(retry.status).toBe(200)
    runtime.completeDeferredWait()
    const stream = await retry.text()
    expect(stream).toContain("Claude handled:")
    expect(stream).toContain("Long shared turn")
    expect(stream).toContain("data: [DONE]")
    expect(runtime.sends).toHaveLength(1)
    expect(runtime.stopAttempts).toHaveLength(0)
  })

  test("an abandoned cancelled stream resets its worker after the retry grace", async () => {
    const runtime = new FakeRuntime()
    runtime.deferWait = true
    const broker = makeBroker(runtime, 5)
    const cancelled = new AbortController()
    const response = await fetch(`${broker.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: headers(broker, { message: "abandoned-stream" }),
      body: body("Abandoned work", true),
      signal: cancelled.signal,
    })
    const reader = response.body?.getReader()
    if (!reader) throw new Error("expected a streaming response body")
    expect((await reader.read()).done).toBe(false)
    cancelled.abort("user cancelled")
    await reader.cancel("user cancelled").catch(() => undefined)
    await Bun.sleep(50)

    expect(runtime.stopAttempts).toHaveLength(1)
    expect([...runtime.workers.values()][0]).toMatchObject({ online: false, phase: "offline" })
  })

  test("sends only new turns and fresh-bootstraps when OpenCode history diverges", async () => {
    const runtime = new FakeRuntime()
    const broker = makeBroker(runtime)
    const call = (message: string, messages: unknown[]) =>
      fetch(`${broker.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: headers(broker, { message }),
        body: JSON.stringify({ model: "sonnet", messages }),
      })

    const first = await call("turn-1", [{ role: "user", content: "First turn" }])
    expect(first.status).toBe(200)
    const firstText = "Claude handled: First turn"
    expect(await first.json()).toMatchObject({ choices: [{ message: { content: firstText } }] })

    const second = await call("turn-2", [
      { role: "user", content: "First turn" },
      { role: "assistant", content: firstText },
      { role: "user", content: "Second turn" },
    ])
    expect(second.status).toBe(200)
    expect(runtime.starts).toHaveLength(1)
    expect(runtime.sends.at(-1)?.text).toBe("Second turn")

    const divergent = await call("turn-3", [
      { role: "user", content: "A different earlier turn" },
      { role: "assistant", content: "A different answer" },
      { role: "user", content: "Continue from the reverted history" },
    ])
    expect(divergent.status).toBe(200)
    expect(runtime.starts).toHaveLength(2)
    expect(runtime.starts.at(-1)).toMatchObject({ resume: false, replace: true })
    expect(runtime.sends.at(-1)?.text).toContain("taking over an existing OpenCode conversation")
    expect(runtime.sends.at(-1)?.text).toContain("A different earlier turn")
  })

  test("binds retry ids to transcript history and never reuses a stale answer", async () => {
    const runtime = new FakeRuntime()
    const broker = makeBroker(runtime)
    const call = (messages: unknown[]) =>
      fetch(`${broker.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: headers(broker, { message: "same-message-id" }),
        body: JSON.stringify({ model: "sonnet", messages }),
      })

    const first = await call([
      { role: "user", content: "Original history" },
      { role: "assistant", content: "Original answer" },
      { role: "user", content: "Same latest turn" },
    ])
    expect(first.status).toBe(200)
    const firstRequest = runtime.sends.at(-1)?.requestId

    const changed = await call([
      { role: "user", content: "Changed history" },
      { role: "assistant", content: "Changed answer" },
      { role: "user", content: "Same latest turn" },
    ])
    expect(changed.status).toBe(200)
    expect(runtime.sends).toHaveLength(2)
    expect(runtime.sends.at(-1)?.requestId).not.toBe(firstRequest)
    expect(runtime.starts.at(-1)).toMatchObject({ resume: false, replace: true })
  })

  test("a delayed retry cannot move the transcript cursor behind a newer turn", async () => {
    const runtime = new FakeRuntime()
    const broker = makeBroker(runtime)
    const call = (message: string, messages: unknown[]) =>
      fetch(`${broker.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: headers(broker, { message }),
        body: JSON.stringify({ model: "sonnet", messages }),
      })

    await call("turn-one", [{ role: "user", content: "First" }])
    const firstText = "Claude handled: First"
    await call("turn-two", [
      { role: "user", content: "First" },
      { role: "assistant", content: firstText },
      { role: "user", content: "Second" },
    ])
    const worker = [...runtime.workers.values()][0]
    const advanced = worker?.picker_cursor?.last_request_id

    const retry = await call("turn-one", [{ role: "user", content: "First" }])
    expect(retry.status).toBe(200)
    expect(runtime.sends).toHaveLength(2)
    expect(worker?.picker_cursor?.last_request_id).toBe(advanced)
  })

  test("stops and marks a picker worker for a fresh session after timeout", async () => {
    const runtime = new FakeRuntime()
    const broker = makeBroker(runtime)
    runtime.outcome = "pending"
    const timedOut = await fetch(`${broker.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: headers(broker, { message: "slow" }),
      body: body("Long task"),
    })
    expect(timedOut.status).toBe(504)
    const worker = [...runtime.workers.values()][0]
    expect(worker?.online).toBe(false)
    expect(worker?.picker_cursor?.reset_required).toBe(true)

    runtime.outcome = "final"
    const next = await fetch(`${broker.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: headers(broker, { message: "after-timeout" }),
      body: JSON.stringify({
        model: "sonnet",
        messages: [
          { role: "user", content: "Long task" },
          { role: "user", content: "Start safely after cancellation" },
        ],
      }),
    })
    expect(next.status).toBe(200)
    expect(runtime.starts.at(-1)).toMatchObject({ resume: false, replace: true })
  })

  test("a stale timeout cannot stop a replacement worker generation", async () => {
    const runtime = new FakeRuntime()
    const broker = makeBroker(runtime)
    runtime.outcome = "pending"
    runtime.rotateGenerationAfterReset = true

    const timedOut = await fetch(`${broker.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: headers(broker, { message: "generation-race" }),
      body: body("Long task"),
    })
    expect(timedOut.status).toBe(504)
    const worker = [...runtime.workers.values()][0]
    expect(worker?.online).toBe(true)
    expect(runtime.stopAttempts).toHaveLength(1)
    expect(runtime.stopAttempts[0]?.expectedGeneration).not.toBe(worker?.generation)
  })

  test("generation-fences picker delivery when a worker is replaced before send", async () => {
    const runtime = new FakeRuntime()
    const broker = makeBroker(runtime)
    runtime.rotateBeforeSend = true

    const response = await fetch(`${broker.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: headers(broker, { message: "replacement-race" }),
      body: body("Do not deliver to a replacement"),
    })

    expect(response.status).toBe(503)
    expect(runtime.sends).toHaveLength(0)
  })

  test("returns questions normally and maps subscription limits to 429", async () => {
    const runtime = new FakeRuntime()
    const broker = makeBroker(runtime)
    runtime.outcome = "question"
    const question = await fetch(`${broker.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: headers(broker, { message: "question" }),
      body: body("Choose"),
    })
    expect(question.status).toBe(200)
    expect(await question.json()).toMatchObject({
      choices: [{ message: { content: "Which branch should I use?" } }],
    })

    runtime.outcome = "rate_limit"
    const limited = await fetch(`${broker.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: headers(broker, { message: "limited", session: "limited-session" }),
      body: body("More work"),
    })
    expect(limited.status).toBe(429)
    expect(await limited.json()).toMatchObject({
      error: { code: "rate_limit", message: expect.stringContaining("rate limit") },
    })
  })

  test("publishes official custom-provider configuration without a persisted secret", () => {
    const runtime = new FakeRuntime()
    const broker = makeBroker(runtime)
    const config = pickerProviderConfig(broker)
    expect(config).toMatchObject({
      npm: "@ai-sdk/openai-compatible",
      name: "OpenClaude (Claude Code)",
      options: { baseURL: `${broker.baseUrl}/v1`, timeout: false },
      models: {
        sonnet: { name: "Claude Code Sonnet", tool_call: false },
        opus: { name: "Claude Code Opus", tool_call: false },
        fable: { name: "Claude Code Fable", tool_call: false },
      },
    })
    expect((config.options as Record<string, unknown>).chunkTimeout).toBeUndefined()
    expect(JSON.stringify(config)).not.toContain(broker.token)
  })
})
