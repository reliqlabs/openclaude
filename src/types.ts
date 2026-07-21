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

export type RequestPhase = "sent" | "working" | "finishing" | "completed" | "needs_input" | "failed"

export type ReplyKind = "progress" | "final" | "question" | "error"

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
  }
  error?: string
}

export interface ClaudeReply {
  kind: ReplyKind
  text: string
  created_at: string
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
  owner?: PickerWorkerOwner
  /** Atomic admission fence used by callers that scoped an existing worker before launching. */
  expectedPreviousGeneration?: string | null
  home?: string
}
