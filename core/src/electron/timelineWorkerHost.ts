import { randomUUID } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import type { AllocationLease } from './attachmentRuntime'
import type { AttachmentKey } from '../voice/localMediaProtocol'
import type { TimelineCommand, TimelineNotice, TimelineStart } from './timelineWorker'

/** Main owns texture leases through reference retirement, even after the audio worker exits. */
export class TimelineWorkerHost {
  private readonly token = randomUUID()
  private readonly worker: Worker
  private readonly exit: Promise<void>
  private acknowledgedClose = false
  private drained = false
  private exited = false
  private closing?: { promise: Promise<void>, reject: (error: Error) => void }

  constructor(socketPath: string, nativeAddonPath: string, target: AttachmentKey,
    private claim: (token: string, allocation: bigint) => AllocationLease,
    receive: (event: { type: 'attached' } | { type: 'ended' } | { type: 'picture' | 'layout', wire: Uint8Array }
      | { type: 'position', samplePosition: bigint, observedNs: bigint, valid: boolean } | { type: 'failed', message: string }) => void) {
    const start: TimelineStart = { token: this.token, socketPath, nativeAddonPath, target }
    this.worker = new Worker(require.resolve('./timelineWorker'), { workerData: start })
    this.exit = new Promise((resolve, reject) => {
      this.worker.once('exit', code => {
        this.exited = true
        if (this.acknowledgedClose && code === 0) {
          resolve()
          if (this.drained) receive({ type: 'ended' })
        }
        else {
          const error = new Error('avatar audio worker exited unexpectedly (' + code + ')')
          reject(error)
          receive({ type: 'failed', message: error.message })
        }
      })
    })
    void this.exit.catch(() => {})
    this.worker.on('error', error => receive({ type: 'failed', message: error instanceof Error ? error.message : String(error) }))
    this.worker.on('message', (event: TimelineNotice) => {
      if (event.type === 'closed') { this.acknowledgedClose = true; this.drained = event.drained }
      else if (event.type === 'closeFailed') {
        const attempt = this.closing
        this.closing = undefined
        if (attempt) attempt.reject(new Error(event.message))
        else receive({ type: 'failed', message: event.message })
      } else if (event.type === 'attached') receive({ type: 'attached' })
      else if (event.type === 'failed') receive({ type: 'failed', message: event.message })
      else if (event.type === 'position') receive(event)
      else if (event.type === 'picture' || event.type === 'layout') receive({ type: event.type, wire: event.wire })
    })
  }
  retainAllocation(allocation: bigint) { return this.claim(this.token, allocation) }
  acceptLayout(allocation: bigint) { this.send({ type: 'accept', allocation }) }
  sendControl(wire: Uint8Array) { this.send({ type: 'control', wire }) }
  private send(command: TimelineCommand) { this.worker.postMessage(command) }
  close(): Promise<void> {
    if (this.acknowledgedClose || this.exited) return this.exit
    if (this.closing) return this.closing.promise
    let reject!: (error: Error) => void
    const attempt = new Promise<void>((resolve, fail) => { reject = fail; this.exit.then(resolve, fail) })
    this.closing = { promise: attempt, reject }
    this.send({ type: 'close' })
    return attempt
  }
}
