import { digest, PickerError } from "../picker/core.js"
import type { HostToolChoice, HostToolSpec } from "../types.js"
import type { PiContext, PiSimpleStreamOptions } from "./pi-types.js"
import { canonicalToolJson } from "./tool-protocol.js"

const MAX_HOST_TOOLS = 256
const MAX_TOOL_DESCRIPTION_BYTES = 20_000
const MAX_TOOL_SCHEMA_BYTES = 100_000
const MAX_TOOL_CATALOG_BYTES = 350_000
const MAX_CHANNEL_PROMPT_BYTES = 500_000
const utf8 = new TextEncoder()
const OMP_INBAND_TOOL_PROMPT_PREFIX = [
  "# Tools",
  "",
  "You may call one or more functions to assist with the user query.",
  "Tool calls are emitted as text using the exact syntax below, not as native provider tool messages.",
].join("\n")

export interface OmpToolContract {
  tools: HostToolSpec[]
  choice: HostToolChoice
  key: string
}

function byteLength(value: string): number {
  return utf8.encode(value).byteLength
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0)
    if (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f)) return true
  }
  return false
}

function schemaForTool(name: string, value: unknown): Record<string, unknown> {
  const fallback = { type: "object", properties: {}, additionalProperties: true }
  if (value === undefined) return fallback
  let serialized: string
  try {
    serialized = JSON.stringify(value)
  } catch (error) {
    throw new PickerError(
      `OMP tool ${name} has a non-serializable parameter schema: ${error instanceof Error ? error.message : String(error)}`,
      400,
      "invalid_tool_schema",
    )
  }
  if (typeof serialized !== "string") {
    throw new PickerError(
      `OMP tool ${name} parameter schema must be JSON-serializable`,
      400,
      "invalid_tool_schema",
    )
  }
  if (byteLength(serialized) > MAX_TOOL_SCHEMA_BYTES) {
    throw new PickerError(
      `OMP tool ${name} parameter schema exceeds ${MAX_TOOL_SCHEMA_BYTES} bytes`,
      413,
      "tool_schema_too_large",
    )
  }
  const parsed = JSON.parse(serialized) as unknown
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PickerError(
      `OMP tool ${name} parameter schema must be a JSON object`,
      400,
      "invalid_tool_schema",
    )
  }
  return parsed as Record<string, unknown>
}

function normalizeTools(context: PiContext): HostToolSpec[] {
  const raw = Array.isArray(context.tools) ? context.tools : []
  if (raw.length > MAX_HOST_TOOLS) {
    throw new PickerError(
      `OMP offered ${raw.length} tools; OpenClaude supports at most ${MAX_HOST_TOOLS} per turn`,
      413,
      "tool_catalog_too_large",
    )
  }
  const names = new Set<string>()
  const tools = raw.map((entry, index): HostToolSpec => {
    if (!entry || typeof entry !== "object") {
      throw new PickerError(`OMP tool at index ${index} is invalid`, 400, "invalid_tool")
    }
    const candidate = entry as {
      name?: unknown
      description?: unknown
      parameters?: unknown
    }
    const name = typeof candidate.name === "string" ? candidate.name.trim() : ""
    if (!name || name.length > 256 || hasControlCharacter(name)) {
      throw new PickerError(`OMP tool at index ${index} has an invalid name`, 400, "invalid_tool")
    }
    if (names.has(name)) {
      throw new PickerError(`OMP offered duplicate tool name: ${name}`, 400, "invalid_tool")
    }
    names.add(name)
    const description =
      typeof candidate.description === "string" ? candidate.description.trim() : undefined
    if (description && byteLength(description) > MAX_TOOL_DESCRIPTION_BYTES) {
      throw new PickerError(
        `OMP tool ${name} description exceeds ${MAX_TOOL_DESCRIPTION_BYTES} bytes`,
        413,
        "tool_catalog_too_large",
      )
    }
    return {
      name,
      ...(description ? { description } : {}),
      input_schema: schemaForTool(name, candidate.parameters),
    }
  })
  if (byteLength(canonicalToolJson(tools)) > MAX_TOOL_CATALOG_BYTES) {
    throw new PickerError(
      `OMP tool catalog exceeds ${MAX_TOOL_CATALOG_BYTES} bytes`,
      413,
      "tool_catalog_too_large",
    )
  }
  return tools
}

function assertNativeToolTransport(context: PiContext): void {
  const ownedDialect = context.systemPrompt?.some((entry) => {
    if (typeof entry !== "string") return false
    const prompt = entry.trimStart()
    return (
      prompt.startsWith(OMP_INBAND_TOOL_PROMPT_PREFIX) &&
      prompt.includes("\n<tools>\n") &&
      prompt.includes("\n</tools>\n")
    )
  })
  if (!ownedDialect) return
  throw new PickerError(
    "OpenClaude requires OMP's native tool transport; set tools.format to native (or auto when it resolves to native) and unset PI_DIALECT",
    409,
    "unsupported_tool_dialect",
  )
}

function selectedTool(choice: HostToolChoice): string | undefined {
  if (typeof choice === "string") return undefined
  if (choice.type === "tool") return choice.name
  return "function" in choice ? choice.function.name : choice.name
}

function normalizeChoice(
  choice: PiSimpleStreamOptions["toolChoice"],
  tools: readonly HostToolSpec[],
): HostToolChoice {
  const normalized = choice ?? "auto"
  const selected = selectedTool(normalized)
  if (selected && !tools.some((tool) => tool.name === selected)) {
    throw new PickerError(
      `OMP selected an unavailable tool: ${selected}`,
      400,
      "invalid_tool_choice",
    )
  }
  if ((normalized === "any" || normalized === "required") && tools.length === 0) {
    throw new PickerError(
      "OMP requires a tool call but offered no tools",
      409,
      "unsatisfiable_tool_choice",
    )
  }
  return normalized
}

export function ompToolContract(
  context: PiContext,
  choice: PiSimpleStreamOptions["toolChoice"],
): OmpToolContract {
  assertNativeToolTransport(context)
  if (choice === "none") {
    const tools: HostToolSpec[] = []
    return {
      tools,
      choice,
      key: digest(`${canonicalToolJson(tools)}\0${canonicalToolJson(choice)}`, 24),
    }
  }
  const tools = normalizeTools(context)
  const normalizedChoice = normalizeChoice(choice, tools)
  return {
    tools,
    choice: normalizedChoice,
    key: digest(`${canonicalToolJson(tools)}\0${canonicalToolJson(normalizedChoice)}`, 24),
  }
}

function choiceInstruction(choice: HostToolChoice): string {
  if (choice === "none") return "Do not request a tool on this turn."
  if (choice === "any" || choice === "required") {
    return "You must request exactly one offered tool before giving a final answer."
  }
  const selected = selectedTool(choice)
  if (selected) return `You must request the ${JSON.stringify(selected)} tool and no other tool.`
  return "Request one offered tool when it is needed; otherwise give the final answer."
}

export function ompToolPrompt(base: string, requestId: string, contract: OmpToolContract): string {
  const toolCatalog = canonicalToolJson(contract.tools)
  const bridge = [
    "<openclaude-omp-tool-bridge>",
    "OMP is the sole tool executor and approval authority for this request. Claude native tools are unavailable.",
    `The active request_id is ${JSON.stringify(requestId)}.`,
    "To request a host tool, call mcp__openclaude__omp_tool with that exact request_id, an exact offered tool name, and one arguments object.",
    "Request at most one host tool in this Claude turn, then stop. Never fabricate its result or encode a tool request as prose.",
    "When no tool call is needed, send the user-facing answer through mcp__openclaude__reply as usual.",
    `Tool choice: ${choiceInstruction(contract.choice)}`,
    `Offered OMP tools (descriptions and JSON Schemas): ${toolCatalog}`,
    "</openclaude-omp-tool-bridge>",
  ].join("\n")
  const prompt = `${base}\n\n${bridge}`
  if (byteLength(prompt) > MAX_CHANNEL_PROMPT_BYTES) {
    throw new PickerError(
      `OMP prompt plus tool catalog exceeds ${MAX_CHANNEL_PROMPT_BYTES} bytes`,
      413,
      "prompt_too_large",
    )
  }
  return prompt
}
