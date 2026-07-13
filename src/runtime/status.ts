import type { ClaudeStatus } from "../types.js"

export function mergeClaudeStatus(
  previous: ClaudeStatus | undefined,
  input: Record<string, unknown>,
  capturedAt = new Date().toISOString(),
): ClaudeStatus {
  const incomingLimits = input.rate_limits
  const hasIncomingLimits =
    Boolean(incomingLimits) && typeof incomingLimits === "object" && !Array.isArray(incomingLimits)
  const incomingSession = typeof input.session_id === "string" ? input.session_id : undefined
  const sameSession = Boolean(incomingSession && incomingSession === previous?.session_id)
  const nowSeconds = Date.parse(capturedAt) / 1_000
  const preservedLimits = sameSession
    ? {
        ...(previous?.rate_limits?.five_hour &&
        previous.rate_limits.five_hour.resets_at > nowSeconds
          ? { five_hour: previous.rate_limits.five_hour }
          : {}),
        ...(previous?.rate_limits?.seven_day &&
        previous.rate_limits.seven_day.resets_at > nowSeconds
          ? { seven_day: previous.rate_limits.seven_day }
          : {}),
      }
    : undefined
  const hasPreservedLimits = Boolean(
    preservedLimits && Object.keys(preservedLimits).length > 0,
  )
  return {
    ...input,
    captured_at: capturedAt,
    ...(hasIncomingLimits
      ? { rate_limits_captured_at: capturedAt }
      : hasPreservedLimits
        ? {
            rate_limits: preservedLimits,
            rate_limits_captured_at:
              previous?.rate_limits_captured_at ?? previous?.captured_at ?? capturedAt,
          }
        : {}),
  } as ClaudeStatus
}
