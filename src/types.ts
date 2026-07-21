export const PROTOCOL_VERSION = 1 as const

export type WorktreeMode = "current" | "external" | "claude"
export type WorkerPhase =
  | "starting"
  | "idle"
  | "busy"
  | "finishing"
  | "waiting_permission"
  | "offline"
  | "error"

export type RequestPhase =
  | "sent"
  | "working"
  | "finishing"
  | "tool_call"
  | "completed"
  | "needs_input"
  | "failed"

export type ReplyKind = "progress" | "tool" | "final" | "question" | "error"

/** One host-owned tool offered to a Channel turn. */
export interface HostToolSpec {
  name: string
  description?: string
  input_schema: Record<string, unknown>
}

/** OMP's normalized provider tool-choice surface. */
export type HostToolChoice =
  | "auto"
  | "none"
  | "any"
  | "required"
  | { type: "tool"; name: string }
  | { type: "function"; name: string }
  | { type: "function"; function: { name: string } }

/** A durable request for the host to execute one offered tool. */
export interface HostToolCall {
  id: string
  name: string
  arguments: Record<string, unknown>
}

export interface RateLimitWindow {
  used_percentage: number
  resets_at: number
}

export interface ClaudeStatus {
  captured_at: string
  rate_limits_captured_at?: string
  session_id?: string
  prompt_id?: string
  session_name?: string
  version?: string
  cwd?: string
  model?: {
    id?: string
    display_name?: string
  }
  rate_limits?: {
    five_hour?: RateLimitWindow
    seven_day?: RateLimitWindow
  }
  effort?: {
    level?: string
  }
  context_window?: Record<string, unknown>
  cost?: Record<string, unknown>
  workspace?: Record<string, unknown>
  worktree?: {
    name?: string
    path?: string
    branch?: string
    original_cwd?: string
    original_branch?: string
  }
}

export interface PermissionRequest {
  request_id: string
  tool_name: string
  description: string
  input_preview: string
  created_at: string
}

export interface PickerWorkerOwner {
  kind: "opencode_picker" | "omp_picker"
  provider_id: string
  session_id: string
  agent: string
  model: string
}

export interface PickerCursor {
  transcript_hash: string
  last_request_id?: string
  reset_required?: boolean
  updated_at: string
}

export interface WorkerState {
  protocol_version: typeof PROTOCOL_VERSION
  generation: string
  id: string
  phase: WorkerPhase
  session_id: string
  tmux_session: string
  cwd: string
  original_cwd: string
  worktree: {
    mode: WorktreeMode
    name?: string
    path?: string
    branch?: string
  }
  created_at: string
  updated_at: string
  last_seen_at?: string
  development_channel_consent_at?: string
  channel_pid?: number
  port?: number
  active_request_id?: string
  last_completed_prompt_id?: string
  pending_permissions: PermissionRequest[]
  owner?: PickerWorkerOwner
  picker_cursor?: PickerCursor
  launch?: {
    model?: string
    permission_mode?: "acceptEdits" | "auto" | "manual" | "plan" | "bypass"
    tools?: string[]
    strict_mcp_config?: boolean
    setting_sources?: ClaudeSettingSource[]
    disable_auto_memory?: boolean
  }
  /** Durable fence that makes an interrupted tmux shutdown exactly retryable. */
  pending_shutdown?: {
    generation: string
    fence_generation: string
    tmux_session: string
    reason: "worker_stopped" | "worker_restarted"
    kill_tmux: boolean
    requested_at: string
    last_error?: string
  }
  error?: string
}

export interface ClaudeReply {
  kind: ReplyKind
  text: string
  created_at: string
  tool_call?: HostToolCall
  metadata?: Record<string, string>
}

export interface RequestRecord {
  protocol_version: typeof PROTOCOL_VERSION
  id: string
  text: string
  phase: RequestPhase
  created_at: string
  updated_at: string
  replies: ClaudeReply[]
  host_tools?: HostToolSpec[]
  host_tool_choice?: HostToolChoice
  prompt_id?: string
  error?: string
}

export interface HookEvent {
  sequence: string
  captured_at: string
  hook_event_name: string
  session_id?: string
  prompt_id?: string
  cwd?: string
  tool_name?: string
  tool_use_id?: string
  tool_input_preview?: unknown
  duration_ms?: number
  error?: string
  error_details?: string
  message_delta?: string
  final?: boolean
}

export interface WorkerSnapshot extends WorkerState {
  online: boolean
  status?: ClaudeStatus
  recent_events: HookEvent[]
}

export interface StartWorkerOptions {
  id: string
  cwd: string
  worktreeMode?: WorktreeMode
  worktreeName?: string
  externalWorktreePath?: string
  externalBaseRef?: string
  model?: string
  permissionMode?: "acceptEdits" | "auto" | "manual" | "plan" | "bypass"
  resume?: boolean
  replace?: boolean
  acceptDevelopmentChannelRisk?: boolean
  /** Explicitly answer Claude Code's workspace-trust prompt for this launch. */
  acceptWorkspaceTrust?: boolean
  /** Restrict Claude Code's built-in tools. Passed as one comma-separated --tools value. */
  tools?: string[]
  /** Ignore every MCP server except the explicit OpenClaude Channel configuration. */
  strictMcpConfig?: boolean
  /** Filesystem setting sources Claude may load; [] excludes user/project/local discovery. */
  settingSources?: ClaudeSettingSource[]
  /** Disable Claude's per-project auto-memory prompt injection for isolated workers. */
  disableAutoMemory?: boolean
  /** Cancel startup while waiting for lifecycle serialization or Claude to come online. */
  signal?: AbortSignal
  owner?: PickerWorkerOwner
  /** Atomic admission fence used by callers that scoped an existing worker before launching. */
  expectedPreviousGeneration?: string | null
  home?: string
}

export type ClaudeSettingSource = "user" | "project" | "local"
