import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  blockingRequestExitCode,
  formatDoctor,
  parseArgs,
  validateFlags,
  validatePositionals,
} from "../src/cli.js"
import { PROTOCOL_VERSION, type RequestRecord, type WorkerState } from "../src/types.js"

const temporaryHomes: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryHomes.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  )
})

async function runCli(
  args: string[],
  options: { home?: string } = {},
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      ...(options.home ? { OPENCLAUDE_HOME: options.home } : {}),
    },
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}

function request(phase: RequestRecord["phase"], id = "request-1"): RequestRecord {
  const now = new Date().toISOString()
  return {
    protocol_version: PROTOCOL_VERSION,
    id,
    text: "test prompt",
    phase,
    created_at: now,
    updated_at: now,
    replies:
      phase === "failed"
        ? [{ kind: "error", text: "Claude failed the test request", created_at: now }]
        : [],
  }
}

async function workerFixture(
  record: RequestRecord,
  online?: { port: number; token: string },
): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "openclaude-cli-"))
  temporaryHomes.push(home)
  const directory = join(home, "workers", "test-worker")
  await mkdir(join(directory, "requests"), { recursive: true })
  const now = new Date().toISOString()
  const state: WorkerState = {
    protocol_version: PROTOCOL_VERSION,
    generation: "test-generation",
    id: "test-worker",
    phase: online ? "idle" : "offline",
    session_id: "test-session",
    tmux_session: "openclaude-test-worker",
    cwd: process.cwd(),
    original_cwd: process.cwd(),
    worktree: { mode: "current" },
    created_at: now,
    updated_at: now,
    pending_permissions: [],
    ...(online
      ? {
          channel_pid: process.pid,
          port: online.port,
          last_seen_at: now,
        }
      : {}),
  }
  await Promise.all([
    writeFile(join(directory, "state.json"), JSON.stringify(state)),
    writeFile(join(directory, "requests", `${record.id}.json`), JSON.stringify(record)),
    ...(online ? [writeFile(join(directory, "token"), `${online.token}\n`)] : []),
  ])
  return home
}

describe("OpenClaude CLI parsing", () => {
  test("rejects values on dangerous boolean flags", () => {
    for (const flag of [
      "bypass-permissions",
      "replace",
      "fresh",
      "accept-development-channel-risk",
    ]) {
      expect(() => parseArgs([`--${flag}=false`])).toThrow("does not accept a value")
    }
  })

  test("rejects unknown and command-inappropriate flags", () => {
    expect(() => parseArgs(["--worktre", "current"])).toThrow("Unknown option: --worktre")
    expect(() => validateFlags("send", parseArgs(["--replace"]))).toThrow("--replace")
  })

  test("rejects empty and duplicate option values", () => {
    expect(() => parseArgs(["--model="])).toThrow("Missing value for --model")
    expect(() => parseArgs(["--timeout", "1", "--timeout=2"])).toThrow(
      "Option may only be specified once",
    )
  })

  test("preserves equals signs in inline option values", () => {
    expect(parseArgs(["--model=custom=name"]).flags.get("model")).toBe("custom=name")
  })

  test("supports short help and version flags", () => {
    expect(parseArgs(["-h"]).flags.get("help")).toBe(true)
    expect(parseArgs(["-v"]).flags.get("version")).toBe(true)
    expect(() => parseArgs(["-x"])).toThrow("Unknown option: -x")
  })

  test("rejects extra or missing positional arguments", () => {
    expect(() => validatePositionals("wait", parseArgs(["worker"]))).toThrow(
      "openclaude wait <worker> <request-id>",
    )
    expect(() => validatePositionals("status", parseArgs(["first", "second"]))).toThrow(
      "openclaude status [worker]",
    )
    expect(() => validatePositionals("send", parseArgs(["worker"]))).not.toThrow()
  })

  test("keeps positional text after the option separator", () => {
    expect(parseArgs(["worker", "--", "--replace=false"]).positionals).toEqual([
      "worker",
      "--replace=false",
    ])
  })
})

describe("OpenClaude CLI process behavior", () => {
  test("reports the package version", async () => {
    const metadata = (await Bun.file(join(import.meta.dir, "../package.json")).json()) as {
      version: string
    }
    const result = await runCli(["--version"])
    expect(result).toMatchObject({ exitCode: 0, stderr: "" })
    expect(result.stdout.trim()).toBe(metadata.version)
  })

  test("maps blocking request outcomes to stable exit codes", async () => {
    expect(blockingRequestExitCode(request("tool_call"))).toBe(0)
    expect(blockingRequestExitCode(request("completed"))).toBe(0)
    expect(blockingRequestExitCode(request("needs_input"))).toBe(0)
    expect(blockingRequestExitCode(request("failed"))).toBe(1)
    expect(blockingRequestExitCode(request("sent"))).toBe(2)
    expect(blockingRequestExitCode(request("working"))).toBe(2)

    for (const [phase, expected] of [
      ["tool_call", 0],
      ["completed", 0],
      ["failed", 1],
      ["sent", 2],
    ] as const) {
      const record = request(phase)
      const home = await workerFixture(record)
      const result = await runCli(["wait", "test-worker", record.id, "--timeout", "0", "--json"], {
        home,
      })
      expect(result.stderr).toBe("")
      expect(result.exitCode).toBe(expected)
      expect(JSON.parse(result.stdout)).toMatchObject({ id: record.id, phase })
    }
  })

  test("formats a human-readable doctor report", () => {
    const text = formatDoctor({
      ok: false,
      executables: {
        bun: "/bin/bun",
        claude: null,
        tmux: "/bin/tmux",
        git: "/bin/git",
        opencode: "/bin/opencode",
      },
      versions: { bun: "1.3.14" },
      claude: { supported: false, auth: { loggedIn: false } },
      runtime: { path: "/tmp/openclaude", writable: true },
      issues: ["Required executable not found on PATH: claude"],
    })
    expect(text).toContain("✓ bun 1.3.14")
    expect(text).toContain("✗ claude")
    expect(text).toContain("✓ runtime writable: /tmp/openclaude")
    expect(text).toContain("Issues:")
  })

  test("prints a continuation command when a blocking wait times out", async () => {
    const record = request("working")
    const home = await workerFixture(record)
    const result = await runCli(["wait", "test-worker", record.id, "--timeout", "0"], {
      home,
    })
    expect(result.exitCode).toBe(2)
    expect(result.stdout).toContain(`openclaude wait test-worker ${record.id}`)
  })

  test("keeps no-wait submission successful while blocking send reports failure", async () => {
    const token = "test-token"
    const sent = request("sent")
    const failed = request("failed", sent.id)
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(incoming) {
        if (incoming.headers.get("authorization") !== `Bearer ${token}`) {
          return Response.json({ error: "unauthorized" }, { status: 401 })
        }
        return Response.json(incoming.method === "POST" ? sent : failed)
      },
    })

    try {
      if (!server.port) throw new Error("Fake worker server did not bind a port")
      const home = await workerFixture(sent, { port: server.port, token })
      const submitted = await runCli(["send", "test-worker", "test", "--no-wait", "--json"], {
        home,
      })
      expect(submitted.exitCode).toBe(0)
      expect(JSON.parse(submitted.stdout)).toMatchObject({ phase: "sent" })

      const blocking = await runCli(["send", "test-worker", "test", "--timeout", "0", "--json"], {
        home,
      })
      expect(blocking.exitCode).toBe(1)
      expect(JSON.parse(blocking.stdout)).toMatchObject({ phase: "failed" })
    } finally {
      await server.stop(true)
    }
  })
})
