#!/usr/bin/env bun
import { withWorkerLock } from "./runtime/lock.js"
import { atomicWriteJson, readJson, workerPaths } from "./runtime/paths.js"
import { readWorkerState } from "./runtime/state.js"
import { mergeClaudeStatus } from "./runtime/status.js"
import type { ClaudeStatus } from "./types.js"

async function readStdin(): Promise<string> {
  return new Response(Bun.stdin.stream()).text()
}

async function main(): Promise<void> {
  const workerId = process.env.OPENCLAUDE_WORKER_ID
  const generation = process.env.OPENCLAUDE_GENERATION
  if (!workerId || !generation) return

  let input: Record<string, unknown>
  try {
    input = JSON.parse(await readStdin()) as Record<string, unknown>
  } catch {
    return
  }

  const status = await withWorkerLock(workerId, async () => {
    const state = await readWorkerState(workerId)
    if (!state || state.generation !== generation) return undefined
    const statusPath = workerPaths(workerId).status
    const previous = await readJson<ClaudeStatus>(statusPath)
    const next = mergeClaudeStatus(previous, input)
    await atomicWriteJson(statusPath, next)
    return next
  })
  if (!status) return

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
