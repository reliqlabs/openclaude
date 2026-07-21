/**
 * OMP can send a 500 KB UTF-8 prompt containing a serialized tool catalog and
 * the same catalog separately in `host_tools` (up to 350 KB). JSON string
 * escaping can expand a one-byte control character to six bytes, so 4 MiB
 * admits every bounded OMP envelope while retaining a finite transport limit.
 */
export const MAX_CHANNEL_REQUEST_BODY_BYTES = 4 * 1024 * 1024

/** Keep a captured tool call comparable to the existing 500 KB prompt bound. */
export const MAX_HOST_TOOL_ARGUMENT_BYTES = 500_000

const utf8 = new TextEncoder()

export function utf8ByteLength(value: string): number {
  return utf8.encode(value).byteLength
}
