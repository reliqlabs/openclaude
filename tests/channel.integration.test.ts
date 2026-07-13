import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { z } from "zod"
import { PROTOCOL_VERSION, type WorkerState } from "../src/types.js"
import { appendHookEvent, eventFromHook } from "../src/runtime/events.js"
import { atomicWriteJson, ensurePrivateDir, workerPaths, writePrivateText } from "../src/runtime/paths.js"
import { readRequest, readWorkerState } from "../src/runtime/state.js"

const cleanup: string[] = []
const clients: Client[] = []
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)))
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function eventually<T>(fn: () => Promise<T | undefined>, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  do {
    const result = await fn()
    if (result !== undefined) return result
    await Bun.sleep(50)
  } while (Date.now() < deadline)
  throw new Error("Timed out waiting for condition")
}

describe("Claude Channel bridge", () => {
  test("authenticates, injects a request, records a reply, and relays permission", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-channel-test-"))
    cleanup.push(home)
    const id = "integration"
    const paths = workerPaths(id, home)
    await ensurePrivateDir(paths.requests)
    const now = new Date().toISOString()
    const state: WorkerState = {
      protocol_version: PROTOCOL_VERSION,
      generation: crypto.randomUUID(),
      id,
      phase: "starting",
      session_id: crypto.randomUUID(),
      tmux_session: "test",
      cwd: home,
      original_cwd: home,
      worktree: { mode: "current" },
      created_at: now,
      updated_at: now,
      pending_permissions: [],
    }
    await atomicWriteJson(paths.state, state)
    await writePrivateText(paths.token, "test-token\n")

    const env = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    )
    const transport = new StdioClientTransport({
      command: Bun.which("bun") ?? "bun",
      args: [join(import.meta.dir, "..", "src", "channel.ts")],
      env: {
        ...env,
        OPENCLAUDE_HOME: home,
        OPENCLAUDE_WORKER_ID: id,
        OPENCLAUDE_GENERATION: state.generation,
        OPENCLAUDE_PERMISSION_RELAY: "1",
      },
      stderr: "pipe",
    })
    const client = new Client({ name: "openclaude-test", version: "1.0.0" })
    clients.push(client)

    const channelMessages: Array<Record<string, unknown>> = []
    const permissionVerdicts: Array<Record<string, unknown>> = []
    client.setNotificationHandler(
      z.object({
        method: z.literal("notifications/claude/channel"),
        params: z.record(z.string(), z.unknown()),
      }),
      (notification) => {
        channelMessages.push(notification.params)
      },
    )
    client.setNotificationHandler(
      z.object({
        method: z.literal("notifications/claude/channel/permission"),
        params: z.record(z.string(), z.unknown()),
      }),
      (notification) => {
        permissionVerdicts.push(notification.params)
      },
    )
    await client.connect(transport)

    const online = await eventually(async () => {
      const latest = await readWorkerState(id, home)
      return latest?.port ? latest : undefined
    })
    const endpoint = `http://127.0.0.1:${online.port}`
    const headers = { authorization: "Bearer test-token", "content-type": "application/json" }

    const unauthorized = await fetch(`${endpoint}/v1/health`)
    expect(unauthorized.status).toBe(401)

    const traversal = await fetch(`${endpoint}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "no", request_id: "../../escape" }),
    })
    expect(traversal.status).toBe(400)

    const [firstAdmission, secondAdmission] = await Promise.all([
      fetch(`${endpoint}/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "Inspect the project" }),
      }),
      fetch(`${endpoint}/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "This concurrent turn must be rejected" }),
      }),
    ])
    expect([firstAdmission.status, secondAdmission.status].sort()).toEqual([202, 409])
    const firstWon = firstAdmission.status === 202
    const sent = firstWon ? firstAdmission : secondAdmission
    const admittedText = firstWon ? "Inspect the project" : "This concurrent turn must be rejected"
    const request = (await sent.json()) as { id: string }
    await eventually(async () => (channelMessages.length ? channelMessages[0] : undefined))
    expect(channelMessages[0]).toMatchObject({
      content: admittedText,
      meta: { request_id: request.id, worker_id: id },
    })

    await client.notification({
      method: "notifications/claude/channel/permission_request",
      params: {
        request_id: "abcde",
        tool_name: "Bash",
        description: "Run tests",
        input_preview: '{"command":"bun test"}',
      },
    })
    await eventually(async () => {
      const latest = await readWorkerState(id, home)
      return latest?.pending_permissions.length ? latest : undefined
    })
    const [allowVerdict, denyVerdict] = await Promise.all([
      fetch(`${endpoint}/v1/permissions/abcde`, {
        method: "POST",
        headers,
        body: JSON.stringify({ behavior: "allow" }),
      }),
      fetch(`${endpoint}/v1/permissions/abcde`, {
        method: "POST",
        headers,
        body: JSON.stringify({ behavior: "deny" }),
      }),
    ])
    expect([allowVerdict.status, denyVerdict.status].sort()).toEqual([200, 404])
    await eventually(async () => (permissionVerdicts.length ? permissionVerdicts[0] : undefined))
    expect(permissionVerdicts).toHaveLength(1)
    expect(permissionVerdicts[0]).toMatchObject({ request_id: "abcde" })

    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "PreToolUse",
        session_id: state.session_id,
        prompt_id: "prompt-a",
        tool_name: "mcp__openclaude__reply",
      }),
      home,
    )
    const parallelReplies = await Promise.all([
      client.callTool({
        name: "reply",
        arguments: { request_id: request.id, kind: "progress", text: "Inspecting." },
      }),
      client.callTool({
        name: "reply",
        arguments: { request_id: request.id, kind: "final", text: "Project inspected." },
      }),
    ])
    expect(parallelReplies.some((result) => result.isError !== true)).toBe(true)
    const completedResponse = await fetch(`${endpoint}/v1/messages/${request.id}`, { headers })
    const completed = (await completedResponse.json()) as {
      phase: string
      replies: Array<{ kind: string; text: string }>
    }
    expect(completed.phase).toBe("completed")
    expect(
      completed.replies.some(
        (reply) => reply.kind === "final" && reply.text === "Project inspected.",
      ),
    ).toBe(true)

    await client.notification({
      method: "notifications/claude/channel/permission_request",
      params: {
        request_id: "fghij",
        tool_name: "Bash",
        description: "This stale prompt must be ignored",
        input_preview: '{"command":"bun test"}',
      },
    })
    await Bun.sleep(50)
    expect((await readWorkerState(id, home))?.pending_permissions).toHaveLength(0)

    const limited = await fetch(`${endpoint}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "This turn will hit a limit" }),
    })
    const limitedRequest = (await limited.json()) as { id: string }
    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "Stop",
        session_id: state.session_id,
        prompt_id: "prompt-a",
        last_assistant_message: "This belongs to the previous turn.",
      }),
      home,
    )
    await Bun.sleep(2_200)
    const stillActiveResponse = await fetch(`${endpoint}/v1/messages/${limitedRequest.id}`, {
      headers,
    })
    expect((await stillActiveResponse.json()) as { phase: string }).toMatchObject({ phase: "sent" })
    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "StopFailure",
        session_id: state.session_id,
        prompt_id: "prompt-b",
        error: "rate_limit",
        error_details: "429 session window exhausted",
      }),
      home,
    )
    const failed = await eventually(async () => {
      const response = await fetch(`${endpoint}/v1/messages/${limitedRequest.id}`, { headers })
      const body = (await response.json()) as { phase: string; replies: unknown[] }
      return body.phase === "failed" ? body : undefined
    })
    expect(failed).toMatchObject({
      phase: "failed",
      replies: [{ kind: "error", text: expect.stringContaining("session rate limit") }],
    })

    const missingReplyResponse = await fetch(`${endpoint}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "This turn forgets the reply tool" }),
    })
    const missingReplyRequest = (await missingReplyResponse.json()) as { id: string }
    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "Stop",
        session_id: state.session_id,
        prompt_id: "prompt-c",
      }),
      home,
    )
    const missingReply = await eventually(async () => {
      const response = await fetch(`${endpoint}/v1/messages/${missingReplyRequest.id}`, { headers })
      const body = (await response.json()) as { phase: string; replies: unknown[] }
      return body.phase === "failed" ? body : undefined
    })
    expect(missingReply).toMatchObject({
      phase: "failed",
      replies: [{ kind: "error", text: expect.stringContaining("without sending a Channel reply") }],
    })
    expect((await readFile(paths.token, "utf8")).trim()).toBe("test-token")

    const replaced = await readWorkerState(id, home)
    if (!replaced) throw new Error("worker state disappeared")
    replaced.generation = crypto.randomUUID()
    replaced.phase = "offline"
    delete replaced.port
    delete replaced.channel_pid
    await atomicWriteJson(paths.state, replaced)
    await Bun.sleep(2_200)
    expect(await readWorkerState(id, home)).toMatchObject({
      generation: replaced.generation,
      phase: "offline",
    })
  }, 15_000)

  test("fails an active request and goes offline when the MCP transport closes", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-close-test-"))
    cleanup.push(home)
    const id = "transport-close"
    const paths = workerPaths(id, home)
    await ensurePrivateDir(paths.requests)
    const now = new Date().toISOString()
    const state: WorkerState = {
      protocol_version: PROTOCOL_VERSION,
      generation: crypto.randomUUID(),
      id,
      phase: "starting",
      session_id: crypto.randomUUID(),
      tmux_session: "test-close",
      cwd: home,
      original_cwd: home,
      worktree: { mode: "current" },
      created_at: now,
      updated_at: now,
      pending_permissions: [],
    }
    await atomicWriteJson(paths.state, state)
    await writePrivateText(paths.token, "close-token\n")
    const env = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    )
    const client = new Client({ name: "openclaude-close-test", version: "1.0.0" })
    clients.push(client)
    await client.connect(
      new StdioClientTransport({
        command: Bun.which("bun") ?? "bun",
        args: [join(import.meta.dir, "..", "src", "channel.ts")],
        env: {
          ...env,
          OPENCLAUDE_HOME: home,
          OPENCLAUDE_WORKER_ID: id,
          OPENCLAUDE_GENERATION: state.generation,
          OPENCLAUDE_PERMISSION_RELAY: "0",
        },
        stderr: "pipe",
      }),
    )
    const online = await eventually(async () => {
      const latest = await readWorkerState(id, home)
      return latest?.port ? latest : undefined
    })
    const response = await fetch(`http://127.0.0.1:${online.port}/v1/messages`, {
      method: "POST",
      headers: { authorization: "Bearer close-token", "content-type": "application/json" },
      body: JSON.stringify({ text: "Remain active until transport close" }),
    })
    const request = (await response.json()) as { id: string }
    await client.close()

    const failed = await eventually(async () => {
      const record = await readRequest(id, request.id, home)
      return record?.phase === "failed" ? record : undefined
    })
    expect(failed.error).toBe("channel_closed")
    const offline = await eventually(async () => {
      const latest = await readWorkerState(id, home)
      return latest?.phase === "offline" && !latest.port ? latest : undefined
    })
    expect(offline.active_request_id).toBeUndefined()
  })
})
