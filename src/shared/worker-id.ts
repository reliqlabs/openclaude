import { createHash } from "node:crypto"
import { basename } from "node:path"

export function defaultWorker(directory: string): string {
  const slug = basename(directory)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40)
  const digest = createHash("sha256").update(directory).digest("hex").slice(0, 8)
  return `${slug || "project"}-${digest}`
}

export function workerId(
  explicit: string | undefined,
  configured: string | undefined,
  directory: string,
): string {
  return explicit || configured || defaultWorker(directory)
}
