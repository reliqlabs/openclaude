import {
  decidePermission,
  listWorkerSnapshots,
  sendMessage,
  waitForRequest,
  workerSnapshot,
} from "../client.js"
import { startWorker, stopWorker } from "../manager.js"
import type { WorkerRegistry } from "./project-workers.js"

/** Host-facing worker operations shared by every OpenClaude frontend. */
export interface WorkerRuntime extends WorkerRegistry {
  decidePermission: typeof decidePermission
  sendMessage: typeof sendMessage
  startWorker: typeof startWorker
  stopWorker: typeof stopWorker
  waitForRequest: typeof waitForRequest
}

export const defaultWorkerRuntime: WorkerRuntime = {
  decidePermission,
  listWorkerSnapshots,
  sendMessage,
  startWorker,
  stopWorker,
  waitForRequest,
  workerSnapshot,
}
