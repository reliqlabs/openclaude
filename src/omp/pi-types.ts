/**
 * Structural typings for the Oh-My-Pi (omp) extension surface OpenClaude uses.
 *
 * omp ships as a compiled Bun binary that dynamically imports extension
 * modules and injects its API object; depending on @oh-my-pi packages at
 * runtime would duplicate the host's module graph. These types mirror only
 * the consumed subset of packages/coding-agent/src/extensibility/extensions/types.ts
 * and packages/ai/src/types.ts at omp 17.x.
 */

export interface PiTextContent {
  type: "text"
  text: string
}

export interface PiThinkingContent {
  type: "thinking"
  thinking: string
}

export interface PiToolCallContent {
  type: "toolCall"
  id: string
  name: string
  arguments: Record<string, unknown>
}

export interface PiOtherContent {
  type: string
  [key: string]: unknown
}

export type PiUserContent = string | Array<PiTextContent | PiOtherContent>

export interface PiUserMessage {
  role: "user"
  content: PiUserContent
  synthetic?: boolean
  steering?: boolean
  timestamp?: number
}

export interface PiDeveloperMessage {
  role: "developer"
  content: PiUserContent
  timestamp?: number
}

export interface PiUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  totalTokens: number
  /** Required by omp: the footer and session stats dereference usage.cost.total unconditionally. */
  cost: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    total: number
  }
}

export interface PiAssistantMessage {
  role: "assistant"
  content: Array<PiTextContent | PiThinkingContent | PiToolCallContent | PiOtherContent>
  api: string
  provider: string
  model: string
  usage: PiUsage
  stopReason: "stop" | "length" | "toolUse" | "error" | "aborted"
  errorMessage?: string
  /** HTTP-style status used by omp's retry, quota, and authentication classifiers. */
  errorStatus?: number
  /** Optional omp AIError bitset. OpenClaude currently supplies errorStatus instead. */
  errorId?: number
  timestamp: number
}

export interface PiToolResultMessage {
  role: "toolResult"
  toolCallId: string
  toolName: string
  content: Array<PiTextContent | PiOtherContent>
  isError: boolean
  timestamp?: number
}

export type PiMessage =
  | PiUserMessage
  | PiDeveloperMessage
  | PiAssistantMessage
  | PiToolResultMessage

export interface PiContext {
  systemPrompt?: string[]
  messages: PiMessage[]
  tools?: unknown[]
}

export type PiAssistantMessageEvent =
  | { type: "start"; partial: PiAssistantMessage }
  | { type: "thinking_start"; contentIndex: number; partial: PiAssistantMessage }
  | { type: "thinking_delta"; contentIndex: number; delta: string; partial: PiAssistantMessage }
  | { type: "thinking_end"; contentIndex: number; content: string; partial: PiAssistantMessage }
  | { type: "text_start"; contentIndex: number; partial: PiAssistantMessage }
  | { type: "text_delta"; contentIndex: number; delta: string; partial: PiAssistantMessage }
  | { type: "text_end"; contentIndex: number; content: string; partial: PiAssistantMessage }
  | { type: "toolcall_start"; contentIndex: number; partial: PiAssistantMessage }
  | { type: "toolcall_delta"; contentIndex: number; delta: string; partial: PiAssistantMessage }
  | {
      type: "toolcall_end"
      contentIndex: number
      toolCall: PiToolCallContent
      partial: PiAssistantMessage
    }
  | { type: "done"; reason: "stop" | "length" | "toolUse"; message: PiAssistantMessage }
  | { type: "error"; reason: "aborted" | "error"; error: PiAssistantMessage }

export interface PiModel {
  id: string
  provider: string
  api?: string
  name?: string
  [key: string]: unknown
}

export interface PiSimpleStreamOptions {
  signal?: AbortSignal
  sessionId?: string
  cwd?: string
  /** Selected thinking effort (omp Effort enum value: minimal|low|medium|high|xhigh|max). */
  reasoning?: string
  disableReasoning?: boolean
  /** omp uses none for handoff and other side requests that must not execute tools. */
  toolChoice?:
    | "auto"
    | "none"
    | "any"
    | "required"
    | { type: "tool"; name: string }
    | { type: "function"; name: string }
    | { type: "function"; function: { name: string } }
  [key: string]: unknown
}

export interface PiThinkingConfig {
  mode: "effort" | "budget" | "google-level" | "anthropic-adaptive" | "anthropic-budget-effort"
  efforts: readonly string[]
  defaultLevel?: string
  /** Reasoning cannot be disabled for Claude Code; omp should clamp "off" to the minimum effort. */
  requiresEffort?: boolean
}

export interface PiProviderModelConfig {
  id: string
  name: string
  api?: string
  reasoning: boolean
  thinking?: PiThinkingConfig
  input: Array<"text" | "image">
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number }
  contextWindow: number
  maxTokens: number
}

export interface PiProviderConfig {
  baseUrl?: string
  apiKey?: string
  api?: string
  streamSimple?: (
    model: PiModel,
    context: PiContext,
    options?: PiSimpleStreamOptions,
  ) => AsyncIterable<PiAssistantMessageEvent>
  models?: PiProviderModelConfig[]
}

export interface PiAgentToolResult<TDetails = unknown> {
  content: PiTextContent[]
  details?: TDetails
  isError?: boolean
}

export type PiToolUpdateCallback<TDetails = unknown> = (
  partialResult: PiAgentToolResult<TDetails>,
) => void

export interface PiDialogOptions {
  signal?: AbortSignal
  timeout?: number
}

export interface PiExtensionUIContext {
  select(
    title: string,
    options: Array<string | { label: string; description?: string }>,
    dialogOptions?: PiDialogOptions,
  ): Promise<string | undefined>
  confirm(title: string, message: string, dialogOptions?: PiDialogOptions): Promise<boolean>
  notify(message: string, type?: "info" | "warning" | "error"): void
  setStatus(key: string, text: string | undefined): void
  setWidget(
    key: string,
    content: string[] | undefined,
    options?: { placement?: "aboveEditor" | "belowEditor" },
  ): void
}

export interface PiSessionManager {
  getSessionId(): string
}

export interface PiExtensionContext {
  ui: PiExtensionUIContext
  hasUI: boolean
  cwd: string
  sessionManager: PiSessionManager
  setInterval(callback: () => void, ms?: number): unknown
  setTimeout(callback: () => void, ms?: number): unknown
  clearTimer(timer: unknown): void
}

export interface PiToolDefinition<TDetails = unknown> {
  name: string
  label: string
  description: string
  /** Keep the tool in the provider catalog instead of mounting it behind xd:// discovery. */
  loadMode?: "essential" | "discoverable"
  /** Zod (from pi.zod), ArkType, or plain JSON-schema-shaped object. */
  parameters: unknown
  approval?: "read" | "write" | "exec"
  execute(
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: PiToolUpdateCallback<TDetails> | undefined,
    ctx: PiExtensionContext,
  ): Promise<PiAgentToolResult<TDetails>>
}

/** Minimal builder subset of the injected zod/v4 module used for tool schemas. */
export interface PiZodType {
  optional(): PiZodType
  describe(description: string): PiZodType
  regex(pattern: RegExp): PiZodType
  min(value: number): PiZodType
  max(value: number): PiZodType
}

export interface PiZod {
  object(shape: Record<string, PiZodType>): PiZodType
  string(): PiZodType
  number(): PiZodType
  boolean(): PiZodType
  enum(values: readonly string[]): PiZodType
}

export interface PiEvent {
  type: string
  [key: string]: unknown
}

export interface PiExtensionAPI {
  zod: PiZod
  on(
    event: string,
    handler: (event: PiEvent, ctx: PiExtensionContext) => void | Promise<void>,
  ): void
  registerTool(tool: PiToolDefinition): void
  registerCommand(
    name: string,
    options: {
      description?: string
      handler: (args: string, ctx: PiExtensionContext) => Promise<void>
    },
  ): void
  registerFlag(
    name: string,
    options: { description?: string; type: "boolean" | "string"; default?: boolean | string },
  ): void
  getFlag(name: string): boolean | string | undefined
  registerProvider(name: string, config: PiProviderConfig): void
}
