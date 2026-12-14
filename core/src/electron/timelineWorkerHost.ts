import { randomUUID } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import type { AllocationLease } from './attachmentRuntime'
import type { AttachmentKey } from '../voice/localMediaProtocol'
import type { TimelineCommand, TimelineNotice, TimelineStandby, TimelineStart } from './timelineWorker'

export interface StandbyTimelineWorker {
  claim(): Worker | undefined
  dispose(): Promise<void>
}

/** Pre-spawn one standby timeline worker with native addon loaded so the first
 * v3 attach avoids ~55 ms V8 Worker bootstrap on the first-texture critical path. */
export function prewarmTimelineWorker(nativeAddonPath: string): StandbyTimelineWorker {
  const init: TimelineStandby = { standby: true, nativeAddonPath }
  let worker: Worker | undefined = new Worker(require.resolve('./timelineWorker'), { workerData: init })
  let alive = true
  let exited = false
  const onError = () => { alive = false }
  const onExit = () => { alive = false; exited = true }
  worker.once('error', onError)
  worker.once('exit', onExit)
  return {
    claim() {
      if (!worker || !alive || exited) return undefined
      const owned = worker
      worker = undefined
      owned.removeListener('error', onError)
      owned.removeListener('exit', onExit)
      return owned
    },
    async dispose() {
      const owned = worker
      worker = undefined
      if (!owned || exited) return
      owned.removeListener('error', onError)
      owned.removeListener('exit', onExit)
      await new Promise<void>(resolve => {
        owned.once('exit', () => resolve())
        owned.once('error', () => resolve())
        try { owned.postMessage({ type: 'close' } satisfies TimelineCommand) } catch { resolve() }
      })
    },
  }
}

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
    receive: (event: { type: 'audioReady' } | { type: 'attached' } | { type: 'ended' } | { type: 'picture' | 'layout', wire: Uint8Array }
      | { type: 'position', samplePosition: bigint, observedNs: bigint, valid: boolean } | { type: 'failed', message: string }) => void,
    prewarmedWorker?: Worker) {
    const start: TimelineStart = { token: this.token, socketPath, nativeAddonPath, target }
    if (prewarmedWorker) {
      this.worker = prewarmedWorker
    } else {
      this.worker = new Worker(require.resolve('./timelineWorker'), { workerData: start })
    }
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
      } else if (event.type === 'audioReady' || event.type === 'attached') receive({ type: event.type })
      else if (event.type === 'failed') receive({ type: 'failed', message: event.message })
      else if (event.type === 'position') receive(event)
      else if (event.type === 'picture' || event.type === 'layout') receive({ type: event.type, wire: event.wire })
    })
    if (prewarmedWorker) {
      this.send({ type: 'start', socketPath, target, token: this.token })
    }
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
