import { readFile } from "node:fs/promises"
import { workerPaths } from "./runtime/paths.js"
import { listWorkerSnapshots, readRequest, workerSnapshot } from "./runtime/state.js"
import type { RequestRecord, WorkerSnapshot } from "./types.js"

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

interface Connection {
  baseUrl: string
  token: string
}

async function connection(
  workerId: string,
  home?: string,
  expectedGeneration?: string,
): Promise<Connection> {
  const state = await workerSnapshot(workerId, home)
  if (!state) throw new Error(`Unknown OpenClaude worker: ${workerId}`)
  await assertWorkerGeneration(workerId, expectedGeneration, home)
  if (!state.online || !state.port) {
    throw new Error(
      `OpenClaude worker ${workerId} is offline. Attach with: tmux attach -t ${state.tmux_session}`,
    )
  }
  const token = (await readFile(workerPaths(workerId, home).token, "utf8")).trim()
  return { baseUrl: `http://127.0.0.1:${state.port}`, token }
}

async function api<T>(
  workerId: string,
  pathname: string,
  init: RequestInit = {},
  home?: string,
  expectedGeneration?: string,
): Promise<T> {
  const { baseUrl, token } = await connection(workerId, home, expectedGeneration)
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
  await assertWorkerGeneration(workerId, expectedGeneration, home)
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
  } = {},
): Promise<RequestRecord> {
  return api<RequestRecord>(
    workerId,
    "/v1/messages",
    {
      method: "POST",
      body: JSON.stringify({
        text,
        ...(options.requestId ? { request_id: options.requestId } : {}),
      }),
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
  try {
    return await api<RequestRecord>(
      workerId,
      `/v1/messages/${encodeURIComponent(requestId)}`,
      options.signal ? { signal: options.signal } : {},
      options.home,
      options.expectedGeneration,
    )
  } catch (error) {
    if (error instanceof OpenClaudeWorkerChangedError) throw error
    if (!(error instanceof OpenClaudeHttpError)) {
      await assertWorkerGeneration(workerId, options.expectedGeneration, options.home)
      const record = await readRequest(workerId, requestId, options.home)
      if (record) {
        await assertWorkerGeneration(workerId, options.expectedGeneration, options.home)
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

  while (true) {
    if (options.signal?.aborted) throw options.signal.reason ?? new Error("Aborted")
    await options.onBeforePoll?.()
    const record = await getRequest(workerId, requestId, options)
    await options.onPoll?.(record)
    if (record.replies.length !== replyCount) {
      replyCount = record.replies.length
      options.onProgress?.(record)
    }
    if (["completed", "needs_input", "failed"].includes(record.phase)) return record
    if (Date.now() >= deadline) return record
    await Bun.sleep(pollMs)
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
  options: { timeoutMs?: number; home?: string } = {},
): Promise<WorkerSnapshot | undefined> {
  const deadline = Date.now() + (options.timeoutMs ?? 10_000)
  do {
    const snapshot = await workerSnapshot(workerId, options.home)
    if (snapshot?.online) return snapshot
    await Bun.sleep(200)
  } while (Date.now() < deadline)
  return workerSnapshot(workerId, options.home)
}

export { listWorkerSnapshots, workerSnapshot }
