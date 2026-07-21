import type { WorktreeMode } from "../types.js"
import type { PiExtensionAPI } from "./pi-types.js"
import { createOmpPickerProvider } from "./provider.js"
import { attachStatus, registerClaudeCommand } from "./status.js"
import { type OmpToolsConfig, registerWorkerTools } from "./tools.js"

const PERMISSION_MODES = ["manual", "acceptEdits", "auto", "plan", "bypass"] as const
const WORKTREE_MODES = ["current", "external", "claude"] as const

interface OmpExtensionConfig extends OmpToolsConfig {
  picker: boolean
  pickerWaitSeconds: number
}

function invalidEnv(name: string, expected: string, value: string): never {
  throw new Error(`Invalid ${name}=${value}; expected ${expected}`)
}

function envBoolean(env: Record<string, string | undefined>, name: string): boolean | undefined {
  const value = env[name]?.trim()
  if (value === undefined || value === "") return undefined
  if (["1", "true", "yes"].includes(value.toLowerCase())) return true
  if (["0", "false", "no"].includes(value.toLowerCase())) return false
  invalidEnv(name, "a boolean (1/0/true/false)", value)
}

function envNumber(
  env: Record<string, string | undefined>,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const value = env[name]?.trim()
  if (value === undefined || value === "") return undefined
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    invalidEnv(name, `a number from ${min} through ${max}`, value)
  }
  return parsed
}

function envEnum<T extends string>(
  env: Record<string, string | undefined>,
  name: string,
  values: readonly T[],
): T | undefined {
  const value = env[name]?.trim()
  if (value === undefined || value === "") return undefined
  if (!values.includes(value as T)) invalidEnv(name, values.join(" | "), value)
  return value as T
}

export function configFromEnv(env: Record<string, string | undefined>): OmpExtensionConfig {
  const worker = env.OPENCLAUDE_WORKER?.trim()
  const model = env.OPENCLAUDE_MODEL?.trim()
  const permissionMode = envEnum(env, "OPENCLAUDE_PERMISSION_MODE", PERMISSION_MODES)
  return {
    autoStart: envBoolean(env, "OPENCLAUDE_AUTO_START") ?? true,
    worktreeMode: (envEnum(env, "OPENCLAUDE_WORKTREE_MODE", WORKTREE_MODES) ??
      "current") as WorktreeMode,
    waitSeconds: envNumber(env, "OPENCLAUDE_WAIT_SECONDS", 0, 1_800) ?? 120,
    acceptDevelopmentChannelRisk:
      envBoolean(env, "OPENCLAUDE_ACCEPT_DEVELOPMENT_CHANNEL_RISK") ?? false,
    picker: envBoolean(env, "OPENCLAUDE_PICKER") ?? false,
    pickerWaitSeconds: envNumber(env, "OPENCLAUDE_PICKER_WAIT_SECONDS", 1, 7_200) ?? 1_800,
    ...(worker ? { worker } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(model ? { model } : {}),
  }
}

/** Mirror omp's registered boolean-flag parsing during extension startup. */
export function hasOmpPickerFlag(argv: readonly string[]): boolean {
  for (const argument of argv) {
    if (argument === "--") break
    if (argument === "--openclaude-picker" || argument.startsWith("--openclaude-picker=")) {
      return true
    }
  }
  return false
}

/**
 * OpenClaude extension for Oh-My-Pi. Worker tools, the /claude command, and
 * status surfaces register unconditionally; picker mode is opt-in because it
 * grants standing consent to Claude's development-Channel warning and to
 * bypass permissions when omp grants mutation-capable main tools (a model
 * provider cannot pause for Claude's native permission UI). Reduced lanes use
 * plan mode and exact tool lists. Mirrors the OpenCode plugin's gating.
 */
const extension = (pi: PiExtensionAPI): void => {
  const config = configFromEnv(Bun.env)
  pi.registerFlag("openclaude-picker", {
    description:
      "Expose openclaude/{sonnet,opus,fable} as models; mutation-capable main grants run Claude with --dangerously-skip-permissions in the current checkout over the research-preview Channel",
    type: "boolean",
    default: false,
  })

  registerWorkerTools(pi, config)
  registerClaudeCommand(pi)
  attachStatus(pi)

  const sessionRef: { id?: string } = {}
  for (const event of ["session_start", "session_switch", "session_branch", "session_tree"]) {
    pi.on(event, (_event, ctx) => {
      try {
        sessionRef.id = ctx.sessionManager.getSessionId()
      } catch {
        // Session id stays undefined until the next lifecycle event.
      }
    })
  }

  // The provider must register during the factory (omp drains pending provider
  // registrations before the first session_start), but omp applies CLI flag
  // values only after every factory runs, so pi.getFlag returns the registered
  // default here. Read argv directly for the opt-in.
  const flagPassed = hasOmpPickerFlag(Bun.argv)
  const pickerRequested = config.picker || flagPassed
  if (!pickerRequested) return

  // Enabling picker mode is the single opt-in. Its two preconditions are not
  // independent choices: a model provider's streamSimple has no UI handle to
  // relay Claude's permission prompts (so mutation-capable grants need bypass), and
  // they auto-start with no terminal to answer the research-preview Channel
  // warning (so the development-channel risk must be accepted). Both are
  // hard-set for picker workers in createOmpPickerProvider and never leak to the
  // worker tools, which keep their own permission mode.
  const provider = createOmpPickerProvider({
    defaultDirectory: process.cwd(),
    waitSeconds: config.pickerWaitSeconds,
    getSessionId: () => sessionRef.id,
  })
  pi.registerProvider(provider.providerId, provider.providerConfig())

  let noticed = false
  pi.on("session_start", (_event, ctx) => {
    if (noticed || !ctx.hasUI) return
    noticed = true
    ctx.ui.notify(
      "OpenClaude picker is on: mutation-capable main grants run the real Claude Code CLI with --dangerously-skip-permissions in this checkout over Anthropic's research-preview Channel; reduced/no-tools/advisor grants are restricted. The claude_* worker tools are unaffected.",
      "warning",
    )
  })
  // Return the close promise so the host awaits it under its session_shutdown
  // budget; a discarded promise would let omp exit while owned bypass workers
  // are still being generation-fenced and stopped.
  pi.on("session_shutdown", () => provider.close())
}

export default extension
