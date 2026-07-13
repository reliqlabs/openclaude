#!/usr/bin/env bun
import type { ClaudeStatus } from "./types.js"
import { atomicWriteJson, readJson, workerPaths } from "./runtime/paths.js"
import { mergeClaudeStatus } from "./runtime/status.js"

async function readStdin(): Promise<string> {
  return new Response(Bun.stdin.stream()).text()
}

async function main(): Promise<void> {
  const workerId = process.env.OPENCLAUDE_WORKER_ID
  if (!workerId) return

  let input: Record<string, unknown>
  try {
    input = JSON.parse(await readStdin()) as Record<string, unknown>
  } catch {
    return
  }

  const statusPath = workerPaths(workerId).status
  const previous = await readJson<ClaudeStatus>(statusPath)
  const status = mergeClaudeStatus(previous, input)
  await atomicWriteJson(statusPath, status)

  const model = status.model?.display_name ?? status.model?.id ?? "Claude"
  const fiveHour = status.rate_limits?.five_hour?.used_percentage
  const sevenDay = status.rate_limits?.seven_day?.used_percentage
  const limits = [
    fiveHour === undefined ? undefined : `5h ${Math.round(fiveHour)}%`,
    sevenDay === undefined ? undefined : `7d ${Math.round(sevenDay)}%`,
  ].filter(Boolean)
  process.stdout.write(`[${model}]${limits.length ? ` · ${limits.join(" · ")}` : ""}\n`)
}

await main()
