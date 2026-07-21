import type { PermissionRequest } from "../types.js"

/** Stable identity for one permission occurrence, even when Claude reuses its short id. */
export function permissionIdentity(permission: PermissionRequest): string {
  return JSON.stringify([
    permission.request_id,
    permission.tool_name,
    permission.description,
    permission.input_preview,
    permission.created_at,
  ])
}
