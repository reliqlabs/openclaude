import { afterEach, describe, expect, test } from "bun:test"
import {
  createPickerBroker,
  extractPickerTurn,
  type PickerBroker,
  pickerProviderConfig,
  pickerRequestId,
  pickerWorkerId,
} from "../src/opencode/provider.js"
import { createAdmissionPool } from "../src/picker/core.js"
import { FakePickerRuntime as FakeRuntime, snapshot } from "./fake-picker-runtime.js"

const brokers: PickerBroker[] = []
afterEach(async () => {
  await Promise.all(brokers.splice(0).map((broker) => broker.close()))
})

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
  test("aborts a queued admission promptly without letting a later turn bypass its owner", async () => {
    const admissions = createAdmissionPool()
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let firstStarted!: () => void
    const enteredFirst = new Promise<void>((resolve) => {
      firstStarted = resolve
    })
    const liveSignal = new AbortController().signal
    const first = admissions.run("shared-worker", liveSignal, async () => {
      firstStarted()
      await firstGate
      return "first"
    })
    await enteredFirst

    let abortedTaskRan = false
    const controller = new AbortController()
    const second = admissions.run("shared-worker", controller.signal, async () => {
      abortedTaskRan = true
      return "second"
    })
    let thirdTaskRan = false
    const third = admissions.run("shared-worker", liveSignal, async () => {
      thirdTaskRan = true
      return "third"
    })

    controller.abort("queued admission cancelled")
    const cancelled = await Promise.race([
      second.then(
        () => "unexpected success",
        (error) => error,
      ),
      Bun.sleep(250).then(() => "timed out"),
    ])
    expect(cancelled).toBe("queued admission cancelled")
    expect(abortedTaskRan).toBe(false)
    await Bun.sleep(10)
    expect(thirdTaskRan).toBe(false)

    releaseFirst()
    expect(await first).toBe("first")
    expect(await third).toBe("third")
    expect(thirdTaskRan).toBe(true)
  })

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

  test("retries transient exact-generation stop failures during shutdown", async () => {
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

    const stop = runtime.stopWorker.bind(runtime)
    let stopCalls = 0
    runtime.stopWorker = async (...args) => {
      stopCalls++
      if (stopCalls < 3) throw new Error("transient tmux failure")
      return stop(...args)
    }

    await broker.close()
    expect(stopCalls).toBe(3)
    expect(worker.online).toBe(false)
  })

  test("retains ownership when all bounded shutdown attempts fail", async () => {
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

    const stop = runtime.stopWorker.bind(runtime)
    let stopCalls = 0
    runtime.stopWorker = async (...args) => {
      stopCalls++
      if (stopCalls <= 3) throw new Error("persistent tmux failure")
      return stop(...args)
    }

    await expect(broker.close()).rejects.toThrow("failed to stop 1 OpenClaude worker generation")
    expect(stopCalls).toBe(3)
    expect(worker.online).toBe(true)

    await broker.close()
    expect(stopCalls).toBe(4)
    expect(worker.online).toBe(false)
  })

  test("close cancels an in-flight admission and stops its worker within the shutdown budget", async () => {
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

    const startedClosingAt = Date.now()
    await broker.close()
    await request

    expect(Date.now() - startedClosingAt).toBeLessThan(2_000)
    expect(runtime.stopAttempts).toContainEqual({
      id: worker.id,
      expectedGeneration: worker.generation,
    })
    expect(worker.online).toBe(false)
  })

  test("retains a worker returned during close when its first stop fails", async () => {
    const runtime = new FakeRuntime()
    let releaseStart!: () => void
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve
    })
    runtime.startWorker = async (options) => {
      runtime.starts.push(options)
      const worker = snapshot(options)
      runtime.workers.set(worker.id, worker)
      await startGate
      return worker
    }
    const stop = runtime.stopWorker.bind(runtime)
    let stopCalls = 0
    runtime.stopWorker = async (...args) => {
      stopCalls++
      if (stopCalls === 1) throw new Error("transient tmux failure")
      return stop(...args)
    }
    const broker = makeBroker(runtime)
    const request = fetch(`${broker.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: headers(broker, { message: "close-race" }),
      body: body("Do not strand this worker"),
    }).catch(() => undefined)

    for (let attempt = 0; attempt < 100 && runtime.workers.size === 0; attempt++) {
      await Bun.sleep(5)
    }
    const worker = [...runtime.workers.values()][0]
    if (!worker) throw new Error("expected a starting picker worker")
    const closing = broker.close()
    releaseStart()
    await closing
    await request

    expect(stopCalls).toBe(2)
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

  test("does not mask a timeout when its first cleanup attempt fails", async () => {
    const runtime = new FakeRuntime()
    runtime.outcome = "pending"
    const stop = runtime.stopWorker.bind(runtime)
    let stopCalls = 0
    runtime.stopWorker = async (...args) => {
      stopCalls++
      if (stopCalls === 1) throw new Error("transient tmux failure")
      return stop(...args)
    }
    const broker = makeBroker(runtime)

    const timedOut = await fetch(`${broker.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: headers(broker, { message: "cleanup-failure" }),
      body: body("Long task"),
    })
    expect(timedOut.status).toBe(504)
    expect(await timedOut.json()).toMatchObject({ error: { code: "turn_timeout" } })
    expect(stopCalls).toBe(2)

    await broker.close()
    expect(stopCalls).toBe(3)
  })

  test("still stops an uncertain picker turn when reset-cursor persistence fails", async () => {
    const runtime = new FakeRuntime()
    runtime.outcome = "pending"
    runtime.writePickerCursor = async () => {
      throw new Error("cursor storage unavailable")
    }
    const broker = makeBroker(runtime)
    const timedOut = await fetch(`${broker.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: headers(broker, { message: "cursor-write-failure" }),
      body: body("Contain this uncertain turn"),
    })
    expect(timedOut.status).toBe(504)
    expect(await timedOut.json()).toMatchObject({ error: { code: "turn_timeout" } })
    const worker = [...runtime.workers.values()][0]
    if (!worker) throw new Error("expected picker worker")
    expect(runtime.stopAttempts).toContainEqual({
      id: worker.id,
      expectedGeneration: worker.generation,
    })
    expect(worker.online).toBe(false)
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
        sonnet: {
          name: "Claude Code Sonnet",
          tool_call: false,
          limit: { context: 1_000_000, output: 64_000 },
        },
        opus: {
          name: "Claude Code Opus",
          tool_call: false,
          limit: { context: 1_000_000, output: 64_000 },
        },
        fable: {
          name: "Claude Code Fable",
          tool_call: false,
          limit: { context: 1_000_000, output: 64_000 },
        },
      },
    })
    expect((config.options as Record<string, unknown>).chunkTimeout).toBeUndefined()
    expect(JSON.stringify(config)).not.toContain(broker.token)
  })
})
