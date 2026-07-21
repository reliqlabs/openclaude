import type { PiAssistantMessage, PiAssistantMessageEvent } from "./pi-types.js"

/**
 * Structurally compatible stand-in for omp's AssistantMessageEventStream.
 * omp consumes custom-api streams only through async iteration plus result();
 * constructing the host's own class from a dynamically loaded extension would
 * require importing a second copy of @oh-my-pi/pi-ai, so this mirrors the
 * upstream EventStream semantics for exactly that contract.
 */
export class OmpAssistantStream implements AsyncIterable<PiAssistantMessageEvent> {
  private queue: PiAssistantMessageEvent[] = []
  private waiting: Array<{
    resolve: (value: IteratorResult<PiAssistantMessageEvent>) => void
    reject: (error: unknown) => void
  }> = []
  private done = false
  private failed = false
  private error: unknown
  private readonly finalResult: Promise<PiAssistantMessage>
  private resolveFinal!: (message: PiAssistantMessage) => void
  private rejectFinal!: (error: unknown) => void

  constructor() {
    this.finalResult = new Promise<PiAssistantMessage>((resolve, reject) => {
      this.resolveFinal = resolve
      this.rejectFinal = reject
    })
    // Nobody is required to await result(); a fail() must not surface as an
    // unhandled rejection for iteration-only consumers.
    this.finalResult.catch(() => undefined)
  }

  push(event: PiAssistantMessageEvent): void {
    if (this.done) return
    if (event.type === "done") {
      this.done = true
      this.resolveFinal(event.message)
    } else if (event.type === "error") {
      this.done = true
      this.resolveFinal(event.error)
    }
    const waiter = this.waiting.shift()
    if (waiter) waiter.resolve({ value: event, done: false })
    else this.queue.push(event)
  }

  fail(error: unknown): void {
    if (this.done) return
    this.done = true
    this.failed = true
    this.error = error
    this.rejectFinal(error)
    while (this.waiting.length) {
      this.waiting.shift()?.reject(error)
    }
  }

  result(): Promise<PiAssistantMessage> {
    return this.finalResult
  }

  async *[Symbol.asyncIterator](): AsyncIterator<PiAssistantMessageEvent> {
    while (true) {
      const next = this.queue.shift()
      if (next) {
        yield next
        continue
      }
      if (this.failed) throw this.error
      if (this.done) return
      const result = await new Promise<IteratorResult<PiAssistantMessageEvent>>(
        (resolve, reject) => {
          this.waiting.push({ resolve, reject })
        },
      )
      if (result.done) return
      yield result.value
    }
  }
}
