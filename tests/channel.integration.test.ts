import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { z } from "zod"
import { sendMessage } from "../src/client.js"
import { canonicalToolJson } from "../src/omp/tool-protocol.js"
import { appendHookEvent, eventFromHook } from "../src/runtime/events.js"
import {
  atomicWriteJson,
  ensurePrivateDir,
  workerPaths,
  writePrivateText,
} from "../src/runtime/paths.js"
import { readRequest, readWorkerState } from "../src/runtime/state.js"
import {
  MAX_CHANNEL_REQUEST_BODY_BYTES,
  MAX_HOST_TOOL_ARGUMENT_BYTES,
  utf8ByteLength,
} from "../src/transport-limits.js"
import { PROTOCOL_VERSION, type WorkerState } from "../src/types.js"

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
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    )
    const transport = new StdioClientTransport({
      command: Bun.which("bun") ?? "bun",
      args: [join(import.meta.dir, "..", "src", "channel.ts")],
      env: {
        ...env,
        NODE_ENV: "test",
        OPENCLAUDE_HOME: home,
        OPENCLAUDE_WORKER_ID: id,
        OPENCLAUDE_GENERATION: state.generation,
        OPENCLAUDE_PERMISSION_RELAY: "1",
        OPENCLAUDE_TEST_NOTIFICATION_TIMEOUT_MS: "10",
        OPENCLAUDE_TEST_NOTIFICATION_DRAIN_DELAY_MS: "75",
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
    expect(await readWorkerState(id, home)).toMatchObject({
      phase: "busy",
      active_request_id: request.id,
    })
    expect(await readRequest(id, request.id, home)).toMatchObject({ phase: "sent" })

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
    expect([allowVerdict.status, denyVerdict.status].sort()).toEqual([202, 404])
    const queuedVerdict = allowVerdict.status === 202 ? allowVerdict : denyVerdict
    const queuedBody = (await queuedVerdict.json()) as {
      ok: boolean
      behavior: "allow" | "deny"
      delivery_pending: boolean
    }
    expect(queuedBody).toMatchObject({ ok: true, delivery_pending: true })
    await eventually(async () => (permissionVerdicts.length ? permissionVerdicts[0] : undefined))
    expect(permissionVerdicts).toHaveLength(1)
    expect(permissionVerdicts[0]).toMatchObject({
      request_id: "abcde",
      behavior: queuedBody.behavior,
    })
    expect(await readWorkerState(id, home)).toMatchObject({
      phase: "busy",
      active_request_id: request.id,
      pending_permissions: [],
    })
    expect((await fetch(`${endpoint}/v1/health`, { headers })).status).toBe(200)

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
        arguments: {
          request_id: request.id,
          kind: "final",
          text: "Project inspected.",
          metadata: {
            source: "user-visible",
            openclaude_internal_source: "channel_transport",
          },
        },
      }),
    ])
    expect(parallelReplies.some((result) => result.isError !== true)).toBe(true)
    const proposedResponse = await fetch(`${endpoint}/v1/messages/${request.id}`, { headers })
    const proposed = (await proposedResponse.json()) as {
      phase: string
      replies: Array<{ kind: string; text: string }>
    }
    expect(proposed.phase).toBe("finishing")
    expect(
      proposed.replies.some(
        (reply) => reply.kind === "final" && reply.text === "Project inspected.",
      ),
    ).toBe(true)
    const proposedFinal = proposed.replies.find((reply) => reply.kind === "final") as
      | { metadata?: Record<string, string> }
      | undefined
    expect(proposedFinal?.metadata).toEqual({ source: "user-visible" })
    expect(await readWorkerState(id, home)).toMatchObject({
      phase: "finishing",
      active_request_id: request.id,
    })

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

    const premature = await fetch(`${endpoint}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "This turn will hit a limit" }),
    })
    expect(premature.status).toBe(409)
    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "Stop",
        session_id: state.session_id,
        prompt_id: "prompt-a",
        last_assistant_message: "This belongs to the completed turn.",
      }),
      home,
    )
    await eventually(async () => {
      const latest = await readWorkerState(id, home)
      return latest?.phase === "idle" && !latest.active_request_id ? latest : undefined
    })
    const completedResponse = await fetch(`${endpoint}/v1/messages/${request.id}`, { headers })
    expect((await completedResponse.json()) as { phase: string }).toMatchObject({
      phase: "completed",
    })

    const limited = await fetch(`${endpoint}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ text: "This turn will hit a limit" }),
    })
    expect(limited.status).toBe(202)
    const limitedRequest = (await limited.json()) as { id: string }
    // A duplicate terminal hook from the prior prompt must not complete the
    // newly admitted turn.
    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "Stop",
        session_id: state.session_id,
        prompt_id: "prompt-a",
        last_assistant_message: "This duplicate belongs to the previous turn.",
      }),
      home,
    )
    await Bun.sleep(2_200)
    const stillActiveResponse = await fetch(`${endpoint}/v1/messages/${limitedRequest.id}`, {
      headers,
    })
    expect((await stillActiveResponse.json()) as { phase: string }).toMatchObject({ phase: "sent" })
    await client.notification({
      method: "notifications/claude/channel/permission_request",
      params: {
        request_id: "ijkmn",
        tool_name: "Bash",
        description: "This permission races a terminal hook",
        input_preview: '{"command":"echo too-late"}',
      },
    })
    await eventually(async () => {
      const latest = await readWorkerState(id, home)
      return latest?.pending_permissions.some((permission) => permission.request_id === "ijkmn")
        ? latest
        : undefined
    })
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
    const verdictCountBeforeTerminalClaim = permissionVerdicts.length
    const terminalClaim = await fetch(`${endpoint}/v1/permissions/ijkmn`, {
      method: "POST",
      headers,
      body: JSON.stringify({ behavior: "allow" }),
    })
    expect(terminalClaim.status).toBe(404)
    expect(permissionVerdicts).toHaveLength(verdictCountBeforeTerminalClaim)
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
      replies: [
        { kind: "error", text: expect.stringContaining("without sending a Channel reply") },
      ],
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

  test("fails and fences an active request when the MCP transport closes", async () => {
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
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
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
          OPENCLAUDE_PERMISSION_RELAY: "1",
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
    const fenced = await eventually(async () => {
      const latest = await readWorkerState(id, home)
      return latest?.phase === "finishing" && !latest.port ? latest : undefined
    })
    expect(fenced.active_request_id).toBe(request.id)
    fenced.pending_permissions = [
      {
        request_id: "abcde",
        tool_name: "Bash",
        description: "A stale permission from before the terminal fence",
        input_preview: "echo stale",
        created_at: new Date().toISOString(),
      },
    ]
    await atomicWriteJson(paths.state, fenced)

    const replacement = new Client({ name: "openclaude-close-respawn-test", version: "1.0.0" })
    clients.push(replacement)
    await replacement.connect(
      new StdioClientTransport({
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
      }),
    )
    const respawned = await eventually(async () => {
      const latest = await readWorkerState(id, home)
      return latest?.port && latest.phase === "finishing" ? latest : undefined
    })
    expect(respawned.active_request_id).toBe(request.id)
    expect(respawned.error).toBe("channel_closed")
    expect(respawned.pending_permissions).toEqual([])
    const stalePermission = await fetch(`http://127.0.0.1:${respawned.port}/v1/permissions/abcde`, {
      method: "POST",
      headers: { authorization: "Bearer close-token", "content-type": "application/json" },
      body: JSON.stringify({ behavior: "allow" }),
    })
    expect(stalePermission.status).toBe(404)

    const hook = Bun.spawn(
      [Bun.which("bun") ?? "bun", join(import.meta.dir, "..", "src", "hook.ts")],
      {
        env: {
          ...env,
          OPENCLAUDE_HOME: home,
          OPENCLAUDE_WORKER_ID: id,
          OPENCLAUDE_GENERATION: state.generation,
        },
        stdin: "pipe",
        stdout: "pipe",
      },
    )
    hook.stdin.write(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash" }))
    hook.stdin.end()
    const [hookOutput, hookExit] = await Promise.all([
      new Response(hook.stdout).text(),
      hook.exited,
    ])
    expect(hookExit).toBe(0)
    expect(hookOutput).toContain('"permissionDecision":"deny"')
  })

  test("reconciles a correlated Stop before transport-close cleanup", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-stop-close-test-"))
    cleanup.push(home)
    const id = "stop-then-close"
    const paths = workerPaths(id, home)
    await ensurePrivateDir(paths.requests)
    const now = new Date().toISOString()
    const state: WorkerState = {
      protocol_version: PROTOCOL_VERSION,
      generation: crypto.randomUUID(),
      id,
      phase: "starting",
      session_id: crypto.randomUUID(),
      tmux_session: "test-stop-close",
      cwd: home,
      original_cwd: home,
      worktree: { mode: "current" },
      created_at: now,
      updated_at: now,
      pending_permissions: [],
    }
    await atomicWriteJson(paths.state, state)
    await writePrivateText(paths.token, "stop-close-token\n")
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    )
    const client = new Client({ name: "openclaude-stop-close-test", version: "1.0.0" })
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
      headers: { authorization: "Bearer stop-close-token", "content-type": "application/json" },
      body: JSON.stringify({ text: "Finish immediately before transport close" }),
    })
    const request = (await response.json()) as { id: string }
    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "PreToolUse",
        session_id: state.session_id,
        prompt_id: "prompt-stop-close",
        tool_name: "mcp__openclaude__reply",
      }),
      home,
    )
    await client.callTool({
      name: "reply",
      arguments: { request_id: request.id, kind: "final", text: "Finished safely." },
    })
    expect(await readRequest(id, request.id, home)).toMatchObject({ phase: "finishing" })
    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "Stop",
        session_id: state.session_id,
        prompt_id: "prompt-stop-close",
        last_assistant_message: "Finished safely.",
      }),
      home,
    )
    await client.close()

    const completed = await eventually(async () => {
      const record = await readRequest(id, request.id, home)
      return record?.phase === "completed" ? record : undefined
    })
    expect(completed.replies).toContainEqual(
      expect.objectContaining({ kind: "final", text: "Finished safely." }),
    )
    const offline = await eventually(async () => {
      const latest = await readWorkerState(id, home)
      return latest?.phase === "offline" && !latest.active_request_id ? latest : undefined
    })
    expect(offline.error).toBeUndefined()
  })

  test("durably captures an offered OMP host tool and reconciles it as tool_call", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-host-tool-test-"))
    cleanup.push(home)
    const id = "host-tool"
    const paths = workerPaths(id, home)
    await ensurePrivateDir(paths.requests)
    const now = new Date().toISOString()
    const state: WorkerState = {
      protocol_version: PROTOCOL_VERSION,
      generation: crypto.randomUUID(),
      id,
      phase: "starting",
      session_id: crypto.randomUUID(),
      tmux_session: "test-host-tool",
      cwd: home,
      original_cwd: home,
      worktree: { mode: "current" },
      created_at: now,
      updated_at: now,
      pending_permissions: [],
    }
    await atomicWriteJson(paths.state, state)
    await writePrivateText(paths.token, "host-tool-token\n")
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    )
    const client = new Client({ name: "openclaude-host-tool-test", version: "1.0.0" })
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
          OPENCLAUDE_HOST_TOOL_CAPTURE: "1",
        },
        stderr: "pipe",
      }),
    )
    const captureTools = (await client.listTools()).tools
    expect(captureTools.map((tool) => tool.name)).toEqual(["reply", "omp_tool"])
    expect(captureTools.find((tool) => tool.name === "reply")?.description).toContain(
      "active OMP turn",
    )
    expect(captureTools.find((tool) => tool.name === "reply")?.description).not.toContain(
      "OpenCode",
    )

    const online = await eventually(async () => {
      const latest = await readWorkerState(id, home)
      return latest?.port ? latest : undefined
    })
    const endpoint = `http://127.0.0.1:${online.port}`
    const headers = {
      authorization: "Bearer host-tool-token",
      "content-type": "application/json",
    }

    const malformedJson = await fetch(`${endpoint}/v1/messages`, {
      method: "POST",
      headers,
      body: "{",
    })
    expect(malformedJson.status).toBe(400)
    expect(await malformedJson.json()).toEqual({ error: "Request body must be valid JSON" })

    await expect(sendMessage(id, "\0".repeat(700_000), { home })).rejects.toMatchObject({
      status: 413,
      body: {
        limit_bytes: MAX_CHANNEL_REQUEST_BODY_BYTES,
        actual_bytes: expect.any(Number),
      },
    })

    // This is shaped like a worst-case valid OMP request: the catalog is sent
    // as structured host_tools and is also embedded in the prompt. Quotes and
    // backslashes expand again when that prompt is JSON encoded. It exceeded
    // the former 1 MiB transport cap despite staying below the OMP prompt,
    // description, catalog, and tool-count bounds.
    const escapePair = '"\\'
    const escapedTools = Array.from({ length: 16 }, (_, index) => ({
      name: `escaped_${index}`,
      description: escapePair.repeat(4_000),
      input_schema: {
        type: "object",
        properties: { value: { type: "string" } },
      },
    }))
    const escapedCatalog = canonicalToolJson(escapedTools)
    const escapedText = `${escapePair.repeat(80_000)}\n${escapedCatalog}`
    const escapedBody = JSON.stringify({
      text: escapedText,
      request_id: "escaped-envelope",
      host_tools: escapedTools,
      host_tool_choice: { type: "tool", name: "missing" },
    })
    expect(utf8ByteLength(escapedCatalog)).toBeLessThan(350_000)
    expect(utf8ByteLength(escapedText)).toBeLessThan(500_000)
    expect(utf8ByteLength(escapedBody)).toBeGreaterThan(1_048_576)
    expect(utf8ByteLength(escapedBody)).toBeLessThan(MAX_CHANNEL_REQUEST_BODY_BYTES)
    const escapedEnvelope = await fetch(`${endpoint}/v1/messages`, {
      method: "POST",
      headers,
      body: escapedBody,
    })
    // Reaching semantic tool-choice validation proves the body passed the
    // transport-size check without starting a real Channel turn.
    expect(escapedEnvelope.status).toBe(400)
    expect(await escapedEnvelope.json()).toMatchObject({
      error: "host_tool_choice names an unavailable tool: missing",
    })

    const malformed = await fetch(`${endpoint}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        text: "bad contract",
        host_tools: [{ name: "read", input_schema: [] }],
      }),
    })
    expect(malformed.status).toBe(400)

    const automatic = await fetch(`${endpoint}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        text: "Use a tool if it helps",
        request_id: "automatic-tool-race",
        host_tools: [{ name: "read", input_schema: { type: "object" } }],
        host_tool_choice: "auto",
      }),
    })
    expect(automatic.status).toBe(202)
    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "PreToolUse",
        session_id: state.session_id,
        prompt_id: "prompt-automatic-tool",
        tool_name: "mcp__openclaude__reply",
      }),
      home,
    )
    const provisionalFinal = await client.callTool({
      name: "reply",
      arguments: {
        request_id: "automatic-tool-race",
        kind: "final",
        text: "I can answer without it.",
      },
    })
    expect(provisionalFinal.isError).not.toBe(true)
    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "PreToolUse",
        session_id: state.session_id,
        prompt_id: "prompt-automatic-tool",
        tool_name: "mcp__openclaude__omp_tool",
      }),
      home,
    )
    const winningTool = await client.callTool({
      name: "omp_tool",
      arguments: {
        request_id: "automatic-tool-race",
        name: "read",
        arguments: { path: "README.md" },
      },
    })
    expect(winningTool.isError).not.toBe(true)
    expect(await readRequest(id, "automatic-tool-race", home)).toMatchObject({
      phase: "finishing",
      replies: [{ kind: "tool", tool_call: { name: "read" } }],
    })
    const losingDuplicateFinal = await client.callTool({
      name: "reply",
      arguments: {
        request_id: "automatic-tool-race",
        kind: "final",
        text: "This must not replace the tool.",
      },
    })
    expect(losingDuplicateFinal.isError).toBe(true)
    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "Stop",
        session_id: state.session_id,
        prompt_id: "prompt-automatic-tool",
      }),
      home,
    )
    await eventually(async () => {
      const record = await readRequest(id, "automatic-tool-race", home)
      return record?.phase === "tool_call" ? record : undefined
    })

    const mismatched = await fetch(`${endpoint}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        text: "Do not cross prompt boundaries",
        request_id: "mismatched-tool-prompt",
        host_tools: [{ name: "read", input_schema: { type: "object" } }],
        host_tool_choice: "auto",
      }),
    })
    expect(mismatched.status).toBe(202)
    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "PreToolUse",
        session_id: state.session_id,
        prompt_id: "prompt-original-final",
        tool_name: "mcp__openclaude__reply",
      }),
      home,
    )
    expect(
      (
        await client.callTool({
          name: "reply",
          arguments: {
            request_id: "mismatched-tool-prompt",
            kind: "final",
            text: "Keep this answer.",
          },
        })
      ).isError,
    ).not.toBe(true)
    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "PreToolUse",
        session_id: state.session_id,
        prompt_id: "prompt-different-tool",
        tool_name: "mcp__openclaude__omp_tool",
      }),
      home,
    )
    const mismatchedTool = await client.callTool({
      name: "omp_tool",
      arguments: {
        request_id: "mismatched-tool-prompt",
        name: "read",
        arguments: { path: "SECURITY.md" },
      },
    })
    expect(mismatchedTool.isError).toBe(true)
    expect(await readRequest(id, "mismatched-tool-prompt", home)).toMatchObject({
      phase: "finishing",
      prompt_id: "prompt-original-final",
      replies: [{ kind: "final", text: "Keep this answer." }],
    })
    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "Stop",
        session_id: state.session_id,
        prompt_id: "prompt-original-final",
      }),
      home,
    )
    const replyAfterStop = await client.callTool({
      name: "reply",
      arguments: {
        request_id: "mismatched-tool-prompt",
        kind: "progress",
        text: "Too late",
      },
    })
    expect(replyAfterStop.isError).toBe(true)
    expect(await readRequest(id, "mismatched-tool-prompt", home)).toMatchObject({
      phase: "completed",
      replies: [{ kind: "final", text: "Keep this answer." }],
    })

    const stoppedBeforeTool = await fetch(`${endpoint}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        text: "Reject tools after Stop",
        request_id: "stopped-before-tool",
        host_tools: [{ name: "read", input_schema: { type: "object" } }],
        host_tool_choice: "auto",
      }),
    })
    expect(stoppedBeforeTool.status).toBe(202)
    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "PreToolUse",
        session_id: state.session_id,
        prompt_id: "prompt-stopped-before-tool",
        tool_name: "mcp__openclaude__reply",
      }),
      home,
    )
    expect(
      (
        await client.callTool({
          name: "reply",
          arguments: {
            request_id: "stopped-before-tool",
            kind: "final",
            text: "Already complete.",
          },
        })
      ).isError,
    ).not.toBe(true)
    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "Stop",
        session_id: state.session_id,
        prompt_id: "prompt-stopped-before-tool",
      }),
      home,
    )
    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "PreToolUse",
        session_id: state.session_id,
        prompt_id: "prompt-stopped-before-tool",
        tool_name: "mcp__openclaude__omp_tool",
      }),
      home,
    )
    const toolAfterStop = await client.callTool({
      name: "omp_tool",
      arguments: {
        request_id: "stopped-before-tool",
        name: "read",
        arguments: { path: "README.md" },
      },
    })
    expect(toolAfterStop.isError).toBe(true)
    expect(await readRequest(id, "stopped-before-tool", home)).toMatchObject({
      phase: "completed",
      replies: [{ kind: "final", text: "Already complete." }],
    })

    const response = await fetch(`${endpoint}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        text: "Use the required host tool",
        request_id: "host-tool-turn",
        host_tools: [
          {
            name: "read",
            description: "Read one file",
            input_schema: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
          { name: "grep", input_schema: { type: "object" } },
        ],
        host_tool_choice: { type: "tool", name: "read" },
      }),
    })
    expect(response.status).toBe(202)
    expect(await response.json()).toMatchObject({
      id: "host-tool-turn",
      host_tool_choice: { type: "tool", name: "read" },
      host_tools: [{ name: "read" }, { name: "grep" }],
    })

    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "PreToolUse",
        session_id: state.session_id,
        prompt_id: "prompt-wrong-request",
        tool_name: "mcp__openclaude__reply",
      }),
      home,
    )
    const wrongRequestReply = await client.callTool({
      name: "reply",
      arguments: { request_id: "not-the-active-request", kind: "final", text: "Wrong turn" },
    })
    expect(wrongRequestReply.isError).toBe(true)
    expect(await readRequest(id, "host-tool-turn", home)).not.toHaveProperty("prompt_id")

    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "PreToolUse",
        session_id: state.session_id,
        prompt_id: "prompt-host-tool",
        tool_name: "mcp__openclaude__reply",
      }),
      home,
    )

    const prematureFinal = await client.callTool({
      name: "reply",
      arguments: { request_id: "host-tool-turn", kind: "final", text: "Skipped it." },
    })
    expect(prematureFinal.isError).toBe(true)
    expect(prematureFinal.content).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining("requires a call") }),
    )
    const unoffered = await client.callTool({
      name: "omp_tool",
      arguments: { request_id: "host-tool-turn", name: "bash", arguments: {} },
    })
    expect(unoffered.isError).toBe(true)
    const wrongNamedTool = await client.callTool({
      name: "omp_tool",
      arguments: { request_id: "host-tool-turn", name: "grep", arguments: {} },
    })
    expect(wrongNamedTool.isError).toBe(true)
    const oversizedArguments = await client.callTool({
      name: "omp_tool",
      arguments: {
        request_id: "host-tool-turn",
        name: "read",
        arguments: { payload: "x".repeat(MAX_HOST_TOOL_ARGUMENT_BYTES) },
      },
    })
    expect(oversizedArguments.isError).toBe(true)
    expect(oversizedArguments.content).toContainEqual(
      expect.objectContaining({
        text: expect.stringContaining(`${MAX_HOST_TOOL_ARGUMENT_BYTES}-byte limit`),
      }),
    )
    expect(await readRequest(id, "host-tool-turn", home)).toMatchObject({
      phase: "sent",
      replies: [],
    })

    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "PreToolUse",
        session_id: state.session_id,
        prompt_id: "prompt-host-tool",
        tool_name: "mcp__openclaude__omp_tool",
      }),
      home,
    )
    const captured = await client.callTool({
      name: "omp_tool",
      arguments: {
        request_id: "host-tool-turn",
        name: "read",
        arguments: { path: "README.md" },
      },
    })
    expect(captured.isError).not.toBe(true)
    const proposed = await readRequest(id, "host-tool-turn", home)
    const toolReply = proposed?.replies.find((reply) => reply.kind === "tool")
    expect(proposed).toMatchObject({ phase: "finishing", prompt_id: "prompt-host-tool" })
    expect(toolReply).toMatchObject({
      kind: "tool",
      text: expect.stringContaining("[ran tool read args="),
      tool_call: {
        id: expect.stringMatching(/^oc-[0-9a-f-]{36}$/),
        name: "read",
        arguments: { path: "README.md" },
      },
    })
    const duplicate = await client.callTool({
      name: "omp_tool",
      arguments: { request_id: "host-tool-turn", name: "read", arguments: {} },
    })
    expect(duplicate.isError).toBe(true)
    const duplicateReply = await client.callTool({
      name: "reply",
      arguments: { request_id: "host-tool-turn", kind: "error", text: "Too late" },
    })
    expect(duplicateReply.isError).toBe(true)

    await appendHookEvent(
      id,
      eventFromHook({
        hook_event_name: "Stop",
        session_id: state.session_id,
        prompt_id: "prompt-host-tool",
      }),
      home,
    )
    const terminal = await eventually(async () => {
      const record = await readRequest(id, "host-tool-turn", home)
      return record?.phase === "tool_call" ? record : undefined
    })
    expect(terminal.replies.filter((reply) => reply.kind === "tool")).toHaveLength(1)
    expect(await readWorkerState(id, home)).toMatchObject({ phase: "idle" })

    // Exercise the server-side path last because a 413 intentionally closes
    // the HTTP connection without draining the rejected oversized body.
    const serverOversizeBody = JSON.stringify({
      text: "Reject before parsing",
      padding: "x".repeat(MAX_CHANNEL_REQUEST_BODY_BYTES),
    })
    expect(utf8ByteLength(serverOversizeBody)).toBeGreaterThan(MAX_CHANNEL_REQUEST_BODY_BYTES)
    const serverOversize = await fetch(`${endpoint}/v1/messages`, {
      method: "POST",
      headers,
      body: serverOversizeBody,
    })
    expect(serverOversize.status).toBe(413)
    expect(await serverOversize.json()).toMatchObject({
      error: expect.stringContaining(`${MAX_CHANNEL_REQUEST_BODY_BYTES}-byte Channel limit`),
    })
  }, 20_000)

  test("fences malformed active-request bookkeeping when Channel closes", async () => {
    const home = await mkdtemp(join(tmpdir(), "openclaude-malformed-close-test-"))
    cleanup.push(home)
    const id = "malformed-transport-close"
    const paths = workerPaths(id, home)
    await ensurePrivateDir(paths.requests)
    const now = new Date().toISOString()
    const state: WorkerState = {
      protocol_version: PROTOCOL_VERSION,
      generation: crypto.randomUUID(),
      id,
      phase: "busy",
      session_id: crypto.randomUUID(),
      tmux_session: "test-malformed-close",
      cwd: home,
      original_cwd: home,
      worktree: { mode: "current" },
      created_at: now,
      updated_at: now,
      active_request_id: "malformed-request",
      pending_permissions: [],
    }
    await atomicWriteJson(paths.state, state)
    await writeFile(`${paths.requests}/malformed-request.json`, "{bad-json")
    await writePrivateText(paths.token, "malformed-close-token\n")
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    )
    const client = new Client({ name: "openclaude-malformed-close-test", version: "1.0.0" })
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
    await eventually(async () => {
      const latest = await readWorkerState(id, home)
      return latest?.port && latest.phase === "finishing" ? latest : undefined
    })
    await client.close()

    const fenced = await eventually(async () => {
      const latest = await readWorkerState(id, home)
      return latest?.phase === "finishing" && !latest.port && !latest.channel_pid
        ? latest
        : undefined
    })
    expect(fenced.active_request_id).toBe("malformed-request")
    expect(fenced.pending_permissions).toEqual([])
    expect(fenced.error).toContain("malformed active request bookkeeping")

    const hook = Bun.spawn(
      [Bun.which("bun") ?? "bun", join(import.meta.dir, "..", "src", "hook.ts")],
      {
        env: {
          ...env,
          OPENCLAUDE_HOME: home,
          OPENCLAUDE_WORKER_ID: id,
          OPENCLAUDE_GENERATION: state.generation,
        },
        stdin: "pipe",
        stdout: "pipe",
      },
    )
    hook.stdin.write(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash" }))
    hook.stdin.end()
    expect(await new Response(hook.stdout).text()).toContain('"permissionDecision":"deny"')
    expect(await hook.exited).toBe(0)
  })
})
