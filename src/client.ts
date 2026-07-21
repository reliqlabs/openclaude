import { readFile } from "node:fs/promises"
import { workerPaths } from "./runtime/paths.js"
import { listWorkerSnapshots, readRequest, workerSnapshot } from "./runtime/state.js"
import { MAX_CHANNEL_REQUEST_BODY_BYTES, utf8ByteLength } from "./transport-limits.js"
import type { HostToolChoice, HostToolSpec, RequestRecord, WorkerSnapshot } from "./types.js"

export class OpenClaudeHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message)
  }
}

export class OpenClaudeWorkerChangedError extends Error {}

async function assertWorkerGeneration(
  workerId: string,
  expectedGeneration: string | undefined,
  home?: string,
): Promise<void> {
  if (!expectedGeneration) return
  const state = await workerSnapshot(workerId, home)
  if (!state || state.generation !== expectedGeneration) {
    throw new OpenClaudeWorkerChangedError(
      `OpenClaude worker ${workerId} was stopped or replaced during this operation`,
    )
  }
}

async function bindWorkerGeneration(
  workerId: string,
  expectedGeneration: string | undefined,
  home?: string,
): Promise<string> {
  const state = await workerSnapshot(workerId, home)
  if (!state) throw new Error(`Unknown OpenClaude worker: ${workerId}`)
  if (expectedGeneration !== undefined && state.generation !== expectedGeneration) {
    throw new OpenClaudeWorkerChangedError(
      `OpenClaude worker ${workerId} was stopped or replaced during this operation`,
    )
  }
  return expectedGeneration ?? state.generation
}

interface Connection {
  baseUrl: string
  token: string
  generation: string
}

async function connection(
  workerId: string,
  home?: string,
  expectedGeneration?: string,
): Promise<Connection> {
  const state = await workerSnapshot(workerId, home)
  if (!state) throw new Error(`Unknown OpenClaude worker: ${workerId}`)
  if (expectedGeneration !== undefined && state.generation !== expectedGeneration) {
    throw new OpenClaudeWorkerChangedError(
      `OpenClaude worker ${workerId} was stopped or replaced during this operation`,
    )
  }
  if (!state.online || !state.port) {
    throw new Error(
      `OpenClaude worker ${workerId} is offline. Attach with: tmux attach -t ${state.tmux_session}`,
    )
  }
  const token = (await readFile(workerPaths(workerId, home).token, "utf8")).trim()
  // Bind the state snapshot and per-generation token in that order. If a
  // replacement happened before this assertion, reject before transport; if
  // it happens after, the old token cannot authenticate to the new bridge.
  const generation = expectedGeneration ?? state.generation
  await assertWorkerGeneration(workerId, generation, home)
  return { baseUrl: `http://127.0.0.1:${state.port}`, token, generation }
}

async function api<T>(
  workerId: string,
  pathname: string,
  init: RequestInit = {},
  home?: string,
  expectedGeneration?: string,
): Promise<T> {
  const { baseUrl, token, generation } = await connection(workerId, home, expectedGeneration)
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
  })
  const body = (await response.json()) as unknown
  if (!response.ok) {
    const detail =
      body && typeof body === "object" && "error" in body
        ? String((body as { error: unknown }).error)
        : response.statusText
    throw new OpenClaudeHttpError(detail, response.status, body)
  }
  await assertWorkerGeneration(workerId, generation, home)
  return body as T
}

export async function sendMessage(
  workerId: string,
  text: string,
  options: {
    requestId?: string
    home?: string
    signal?: AbortSignal
    expectedGeneration?: string
    hostTools?: HostToolSpec[]
    hostToolChoice?: HostToolChoice
  } = {},
): Promise<RequestRecord> {
  const body = JSON.stringify({
    text,
    ...(options.requestId ? { request_id: options.requestId } : {}),
    ...(options.hostTools ? { host_tools: options.hostTools } : {}),
    ...(options.hostToolChoice !== undefined ? { host_tool_choice: options.hostToolChoice } : {}),
  })
  const bodyBytes = utf8ByteLength(body)
  if (bodyBytes > MAX_CHANNEL_REQUEST_BODY_BYTES) {
    const message = `Request body is ${bodyBytes} bytes after JSON encoding and exceeds the ${MAX_CHANNEL_REQUEST_BODY_BYTES}-byte Channel limit`
    throw new OpenClaudeHttpError(message, 413, {
      error: message,
      actual_bytes: bodyBytes,
      limit_bytes: MAX_CHANNEL_REQUEST_BODY_BYTES,
    })
  }
  return api<RequestRecord>(
    workerId,
    "/v1/messages",
    {
      method: "POST",
      body,
      ...(options.signal ? { signal: options.signal } : {}),
    },
    options.home,
    options.expectedGeneration,
  )
}

export async function getRequest(
  workerId: string,
  requestId: string,
  options: { home?: string; signal?: AbortSignal; expectedGeneration?: string } = {},
): Promise<RequestRecord> {
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new DOMException("The operation was aborted", "AbortError")
  }
  const generation = await bindWorkerGeneration(workerId, options.expectedGeneration, options.home)
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new DOMException("The operation was aborted", "AbortError")
  }
  try {
    return await api<RequestRecord>(
      workerId,
      `/v1/messages/${encodeURIComponent(requestId)}`,
      options.signal ? { signal: options.signal } : {},
      options.home,
      generation,
    )
  } catch (error) {
    if (error instanceof OpenClaudeWorkerChangedError) throw error
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new DOMException("The operation was aborted", "AbortError")
    }
    if (error instanceof DOMException && error.name === "AbortError") throw error
    if (!(error instanceof OpenClaudeHttpError)) {
      await assertWorkerGeneration(workerId, generation, options.home)
      const record = await readRequest(workerId, requestId, options.home)
      if (record) {
        if (options.signal?.aborted) {
          throw options.signal.reason ?? new DOMException("The operation was aborted", "AbortError")
        }
        await assertWorkerGeneration(workerId, generation, options.home)
        return record
      }
    }
    throw error
  }
}

export async function waitForRequest(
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
  const timeoutMs = options.timeoutMs ?? 120_000
  const pollMs = options.pollMs ?? 500
  const deadline = Date.now() + timeoutMs
  let replyCount = -1
  const generation = await bindWorkerGeneration(workerId, options.expectedGeneration, options.home)
  const boundOptions = { ...options, expectedGeneration: generation }

  while (true) {
    if (options.signal?.aborted) throw options.signal.reason ?? new Error("Aborted")
    await options.onBeforePoll?.()
    const record = await getRequest(workerId, requestId, boundOptions)
    await options.onPoll?.(record)
    if (record.replies.length !== replyCount) {
      replyCount = record.replies.length
      options.onProgress?.(record)
    }
    if (["tool_call", "completed", "needs_input", "failed"].includes(record.phase)) return record
    if (Date.now() >= deadline) return record
    if (!options.signal) {
      await Bun.sleep(pollMs)
    } else {
      const signal = options.signal
      await new Promise<void>((resolve, reject) => {
        const completed = () => {
          signal.removeEventListener("abort", aborted)
          resolve()
        }
        const timeout = setTimeout(completed, pollMs)
        const aborted = () => {
          clearTimeout(timeout)
          signal.removeEventListener("abort", aborted)
          reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"))
        }
        signal.addEventListener("abort", aborted, { once: true })
        if (signal.aborted) aborted()
      })
    }
  }
}

export async function decidePermission(
  workerId: string,
  requestId: string,
  behavior: "allow" | "deny",
  options: { home?: string; signal?: AbortSignal; expectedGeneration?: string } = {},
): Promise<{ ok: true; request_id: string; behavior: "allow" | "deny" }> {
  return api(
    workerId,
    `/v1/permissions/${encodeURIComponent(requestId)}`,
    {
      method: "POST",
      body: JSON.stringify({ behavior }),
      ...(options.signal ? { signal: options.signal } : {}),
    },
    options.home,
    options.expectedGeneration,
  )
}

export async function waitForOnline(
  workerId: string,
  options: { timeoutMs?: number; home?: string; signal?: AbortSignal } = {},
): Promise<WorkerSnapshot | undefined> {
  const deadline = Date.now() + (options.timeoutMs ?? 10_000)
  do {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new DOMException("The operation was aborted", "AbortError")
    }
    const snapshot = await workerSnapshot(workerId, options.home)
    if (snapshot?.online) return snapshot
    if (options.signal) {
      const signal = options.signal
      await new Promise<void>((resolve, reject) => {
        const completed = () => {
          signal.removeEventListener("abort", aborted)
          resolve()
        }
        const timeout = setTimeout(completed, 200)
        const aborted = () => {
          clearTimeout(timeout)
          signal.removeEventListener("abort", aborted)
          reject(signal.reason ?? new DOMException("The operation was aborted", "AbortError"))
        }
        signal.addEventListener("abort", aborted, { once: true })
        if (signal.aborted) aborted()
      })
    } else {
      await Bun.sleep(200)
    }
  } while (Date.now() < deadline)
  return workerSnapshot(workerId, options.home)
}

export { listWorkerSnapshots, workerSnapshot }
