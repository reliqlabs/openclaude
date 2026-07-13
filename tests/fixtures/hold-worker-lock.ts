import { withWorkerLock } from "../../src/runtime/lock.js"

const home = process.argv[2]
if (!home) throw new Error("runtime home is required")

await withWorkerLock(
  "cross-process",
  async () => {
    process.stdout.write("locked\n")
    await new Promise<void>(() => undefined)
  },
  { home },
)
