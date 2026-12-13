import { textureDiagnostic, type TextureDiagnosticObserver } from './diagnostics'
import type { TextureIdentity, TextureMessage } from './mainTexture'
import { validateLayoutPair } from '../voice/localMediaState'
import type { AttachmentKey, Layout } from '../voice/localMediaProtocol'

export interface ImportedVideo { getVideoFrame(): VideoFrame, release(): void }
export interface FrameCover {
  submit(frame: VideoFrame, rowOrigin: number, identity?: TextureIdentity): void
  checkReady?(): void
  stage?(allocation: bigint, frame: VideoFrame, rowOrigin: number, identity?: TextureIdentity): void
  presentStaged?(allocation: bigint, identity?: TextureIdentity): void
  discardStaged?(allocation: bigint): void
}
export interface ReceiverEvents {
  submitted(identity: TextureIdentity): void
  retiredUnseen?(identity: TextureIdentity): void
  failed(error: Error): void
}
type ReadyPicture = { imported: ImportedVideo, message: TextureMessage, position: bigint, staged?: boolean }
const errorOf = (value: unknown) => value instanceof Error ? value : new Error(String(value))

/** Electron delivers each transfer on the renderer loop. VideoFrame.close and
 * the native import release have no application callbacks: arbitrary recursive
 * delivery/retry through substituted release methods is not a supported API.
 * Keep genuine failure custody and application-observer close fencing. */
export class TextureReceiver {
  private readonly target: AttachmentKey
  private sequence = 0n
  private ready = new Map<bigint, ReadyPicture>()
  private displayedPosition = -1n
  private previousRefresh?: { sample: bigint, ns: bigint }
  private active = false
  private closed = false
  private healthy = true
  private uncertain: { imported: ImportedVideo, frame?: VideoFrame, error: Error }[] = []
  private pendingClose?: { promise: Promise<void>, resolve(): void, reject(error: Error): void }

  private layouts = new Map<bigint, Layout>()
  private accepted = new Set<bigint>()

  constructor(target: AttachmentKey, layouts: readonly [Layout, Layout],
    private cover: FrameCover, private events: ReceiverEvents,
    private diagnostics?: TextureDiagnosticObserver, private readonly version: 2 | 3 = 2) {
    if (version === 3 && !events.retiredUnseen) throw new Error('timeline requires picture retirement')
    validateLayoutPair(layouts[0], layouts[1])
    for (const layout of layouts) this.layouts.set(layout.allocation, layout)
    this.target = Object.freeze({ ...target })
  }

  accept(imported: ImportedVideo, message: TextureMessage): void {
    this.receive(imported, message, true)
  }

  receive(imported: ImportedVideo, message: TextureMessage, bootstrap = false, stageEarly = false): void {
    const id = message.identity
    const layout = this.layouts.get(id.allocation)
    if (this.closed || !this.healthy || id.sessionId !== this.target.sessionId || id.generation !== this.target.generation
        || id.attachment !== this.target.attachment || !layout || message.rowOrigin !== layout.rowOrigin
        || (bootstrap ? this.accepted.has(id.allocation) : this.accepted.size !== 2)
        || id.sequence !== (bootstrap ? 0n : this.sequence + 1n)
        || (!bootstrap && this.version === 3 && (typeof message.samplePosition !== 'bigint' || message.samplePosition < 0n || this.ready.has(id.allocation)))) {
      const error = new Error('unmatched texture receive'); this.fail(error)
      this.releaseUnseen(imported)
      if (bootstrap) throw error
      return
    }
    if (!bootstrap) this.sequence = id.sequence
    if (!bootstrap && this.version === 3) {
      if (stageEarly && this.cover.stage && this.cover.presentStaged) {
        this.stageEarlyPicture(imported, message, layout)
        return
      }
      this.ready.set(id.allocation, { imported, message, position: message.samplePosition! })
      return
    }
    this.submit(imported, message, layout, bootstrap)
  }

  /** Earliest still-pending audio position. Does not acquire or retire a picture. */
  nextPosition(): bigint | undefined {
    let next: bigint | undefined
    if (!this.closed && this.healthy) {
      for (const { position } of this.ready.values()) {
        if (position > this.displayedPosition && (next === undefined || position < next)) next = position
      }
    }
    return next
  }

  /** Stage any queued unstaged v3 pictures off the T_due presentation window. */
  stagePending(): void {
    if (this.closed || !this.healthy || !this.cover.stage) return
    for (const picture of [...this.ready.values()]) {
      if (picture.staged || this.closed || !this.healthy) continue
      const layout = this.layouts.get(picture.message.identity.allocation)
      if (!layout) continue
      this.ready.delete(picture.message.identity.allocation)
      this.stageEarlyPicture(picture.imported, picture.message, layout)
    }
  }

  /** Select a due picture using the current output sample. Report whether the draw was consumed. */
  refresh(outputSample: bigint, anchor?: { samplePosition: bigint, observedNs?: bigint },
    monotonicNs?: () => bigint, trigger: 'refresh' | 'arrival' | 'position' | 'sample' = 'refresh'): boolean {
    if (this.closed || !this.healthy) return false
    const previous = this.previousRefresh
    if (this.diagnostics && monotonicNs && trigger === 'refresh') {
      try { this.previousRefresh = { sample: outputSample, ns: monotonicNs() } }
      catch { this.previousRefresh = undefined }
    }
    let newest: ReadyPicture | undefined
    for (const picture of this.ready.values()) {
      if (picture.position > this.displayedPosition && picture.position <= outputSample &&
          (!newest || picture.position >= newest.position)) newest = picture
    }
    const through = newest?.position ?? this.displayedPosition
    for (const picture of this.ready.values()) {
      if (picture === newest || picture.position > through) continue
      this.ready.delete(picture.message.identity.allocation)
      if (picture.staged) this.cover.discardStaged?.(picture.message.identity.allocation)
      if (!this.releaseUnseen(picture.imported, picture.message.identity)) return false
    }
    if (!newest || this.closed || !this.healthy) return false
    const { imported, message, position, staged } = newest
    this.ready.delete(message.identity.allocation)
    this.displayedPosition = position
    if (this.diagnostics) textureDiagnostic(this.diagnostics, 'picture.eligible', message.identity, {
      ...(trigger !== 'refresh' ? { trigger } : {}), samplePosition: position.toString(), outputSample: outputSample.toString(),
      ...(previous && { previousRefreshSample: previous.sample.toString(), previousRefreshNs: previous.ns.toString() }),
      ...(anchor && { confirmedSample: anchor.samplePosition.toString() }),
      ...(anchor?.observedNs !== undefined && { observedNs: anchor.observedNs.toString() }),
    }, monotonicNs)
    if (staged && this.cover.presentStaged) {
      this.presentStaged(imported, message)
    } else {
      this.submit(imported, message, this.layouts.get(message.identity.allocation)!, false)
    }
    return true
  }

  /** Called when no display refresh is running (e.g. hidden/minimized window)
   * to return due allocations without drawing them to the cover. */
  retireOverdue(outputSample: bigint): void {
    if (this.closed || !this.healthy) return
    for (const picture of [...this.ready.values()]) {
      if (picture.position > outputSample) continue
      this.ready.delete(picture.message.identity.allocation)
      if (picture.staged) this.cover.discardStaged?.(picture.message.identity.allocation)
      if (picture.position > this.displayedPosition) this.displayedPosition = picture.position
      if (!this.releaseUnseen(picture.imported, picture.message.identity)) return
    }
  }

  private releaseUnseen(imported: ImportedVideo, identity?: TextureIdentity): boolean {
    try { imported.release() }
    catch (caught) {
      const error = errorOf(caught); this.uncertain.push({ imported, error }); this.fail(error); return false
    }
    if (identity && !this.closed && this.healthy) {
      textureDiagnostic(this.diagnostics, 'picture.unseen', identity)
      try { this.events.retiredUnseen!(identity) }
      catch (caught) { this.fail(errorOf(caught)); return false }
    }
    return true
  }

  private stageEarlyPicture(imported: ImportedVideo, message: TextureMessage, layout: Layout): void {
    if (this.uncertain.length) {
      try { imported.release() } catch (caught) { this.uncertain.push({ imported, error: errorOf(caught) }) }
      return
    }
    this.active = true
    let frame: VideoFrame | undefined, error: Error | undefined
    const id = message.identity
    try {
      textureDiagnostic(this.diagnostics, 'receiver.validated', id)
      frame = imported.getVideoFrame()
      if (frame.displayWidth !== layout.width || frame.displayHeight !== layout.height) throw new Error('unexpected texture dimensions')
      this.cover.stage!(id.allocation, frame, message.rowOrigin, id)
    } catch (caught) { error = errorOf(caught); this.fail(error) }
    try { if (frame) { frame.close(); frame = undefined } }
    catch (caught) { error ??= errorOf(caught); this.uncertain.push({ imported, frame, error }); this.fail(error) }
    if (error || this.closed || !this.healthy) {
      this.cover.discardStaged?.(id.allocation)
      try { imported.release() }
      catch (caught) { error ??= errorOf(caught); this.uncertain.push({ imported, error }); this.fail(error) }
    } else {
      this.ready.set(id.allocation, { imported, message, position: message.samplePosition!, staged: true })
    }
    this.active = false
    if (this.pendingClose) {
      if (this.uncertain.length) this.pendingClose.reject(this.uncertain[0].error)
      else this.pendingClose.resolve()
    }
  }

  private presentStaged(imported: ImportedVideo, message: TextureMessage): void {
    if (this.uncertain.length) {
      this.cover.discardStaged?.(message.identity.allocation)
      try { imported.release() } catch (caught) { this.uncertain.push({ imported, error: errorOf(caught) }) }
      return
    }
    this.active = true
    let error: Error | undefined
    try {
      this.cover.presentStaged!(message.identity.allocation, message.identity)
    } catch (caught) {
      this.cover.discardStaged?.(message.identity.allocation)
      error = errorOf(caught); this.fail(error)
    }
    try { imported.release() }
    catch (caught) { error ??= errorOf(caught); this.uncertain.push({ imported, error }); this.fail(error) }
    if (!error && this.healthy && !this.closed) {
      textureDiagnostic(this.diagnostics, 'submission.healthy', message.identity)
      try { this.events.submitted(Object.freeze({ ...message.identity })) }
      catch (caught) { error = errorOf(caught); this.fail(error) }
    }
    this.active = false
    if (this.pendingClose) {
      if (this.uncertain.length) this.pendingClose.reject(this.uncertain[0].error)
      else this.pendingClose.resolve()
    }
  }

  private submit(imported: ImportedVideo, message: TextureMessage, layout: Layout, bootstrap: boolean): void {
    if (this.uncertain.length) {
      const error = this.uncertain[0].error
      try { imported.release() } catch (caught) { this.uncertain.push({ imported, error: errorOf(caught) }) }
      if (bootstrap) throw error
      return
    }
    this.active = true
    let frame: VideoFrame | undefined, error: Error | undefined
    try {
      const id = message.identity
      if (!bootstrap) textureDiagnostic(this.diagnostics, 'receiver.validated', id)
      if (bootstrap) this.cover.checkReady?.()
      frame = imported.getVideoFrame()
      if (frame.displayWidth !== layout.width || frame.displayHeight !== layout.height) throw new Error('unexpected texture dimensions')
      if (!bootstrap) this.cover.submit(frame, message.rowOrigin, message.identity)
    } catch (caught) { error = errorOf(caught); this.fail(error) }
    // Independent obligations; neither failure may skip the other release.
    try { if (frame) { frame.close(); frame = undefined } }
    catch (caught) { error ??= errorOf(caught); this.uncertain.push({ imported, frame, error }); this.fail(error) }
    try { imported.release() }
    catch (caught) { error ??= errorOf(caught); this.uncertain.push({ imported, error }); this.fail(error) }
    if (bootstrap && !error && this.healthy && !this.closed) this.accepted.add(message.identity.allocation)
    if (!bootstrap && !error && this.healthy && !this.closed) {
      textureDiagnostic(this.diagnostics, 'submission.healthy', message.identity)
      try { this.events.submitted(Object.freeze({ ...message.identity })) }
      catch (caught) { error = errorOf(caught); this.fail(error) }
    }
    this.active = false
    if (this.pendingClose) {
      if (this.uncertain.length) this.pendingClose.reject(this.uncertain[0].error)
      else this.pendingClose.resolve()
    }
    if (bootstrap && error) throw error
  }

  close(): Promise<void> {
    this.closed = true; this.healthy = false
    if (this.pendingClose) return this.pendingClose.promise
    let resolve!: () => void, reject!: (error: Error) => void
    const promise = new Promise<void>((a, b) => { resolve = a; reject = b })
    this.pendingClose = { promise, resolve, reject }
    for (const picture of this.ready.values()) {
      if (picture.staged) this.cover.discardStaged?.(picture.message.identity.allocation)
      this.releaseUnseen(picture.imported)
    }
    this.ready.clear()
    if (!this.active) {
      if (this.uncertain.length) reject(this.uncertain[0].error)
      else resolve()
    }
    return promise
  }
  private fail(error: Error) {
    if (!this.healthy) return
    this.healthy = false
    try { this.events.failed(error) } catch { /* failed observer never submits */ }
  }
}
