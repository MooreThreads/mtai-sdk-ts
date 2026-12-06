import { textureDiagnostic, type TextureDiagnosticObserver } from './diagnostics'
import type { TextureIdentity, TextureMessage } from './mainTexture'
import { validateLayoutPair } from '../voice/localMediaState'
import type { AttachmentKey, Layout } from '../voice/localMediaProtocol'

export interface ImportedVideo { getVideoFrame(): VideoFrame, release(): void }
export interface FrameCover { submit(frame: VideoFrame, rowOrigin: number, identity?: TextureIdentity): void, checkReady?(): void }
export interface ReceiverEvents { submitted(identity: TextureIdentity): void, failed(error: Error): void }
const errorOf = (value: unknown) => value instanceof Error ? value : new Error(String(value))

/** Electron delivers each transfer on the renderer loop. VideoFrame.close and
 * the native import release have no application callbacks: arbitrary recursive
 * delivery/retry through substituted release methods is not a supported API.
 * Keep genuine failure custody and application-observer close fencing. */
export class TextureReceiver {
  private readonly target: AttachmentKey
  private sequence = 0n
  private active = false
  private closed = false
  private healthy = true
  private uncertain: { imported: ImportedVideo, frame?: VideoFrame, error: Error }[] = []
  private pendingClose?: { promise: Promise<void>, resolve(): void, reject(error: Error): void }

  private layouts = new Map<bigint, Layout>()
  private accepted = new Set<bigint>()

  constructor(target: AttachmentKey, layouts: readonly [Layout, Layout],
    private cover: FrameCover, private events: ReceiverEvents,
    private diagnostics?: TextureDiagnosticObserver) {
    validateLayoutPair(layouts[0], layouts[1])
    for (const layout of layouts) this.layouts.set(layout.allocation, layout)
    this.target = Object.freeze({ ...target })
  }

  accept(imported: ImportedVideo, message: TextureMessage): void {
    this.receive(imported, message, true)
  }

  receive(imported: ImportedVideo, message: TextureMessage, bootstrap = false): void {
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
      const layout = this.layouts.get(id.allocation)
      if (this.closed || !this.healthy || id.sessionId !== this.target.sessionId || id.generation !== this.target.generation
        || id.attachment !== this.target.attachment || !layout
        || (bootstrap ? this.accepted.has(id.allocation) : this.accepted.size !== 2)
        || id.sequence !== (bootstrap ? 0n : this.sequence + 1n) || message.rowOrigin !== layout.rowOrigin) throw new Error('unmatched texture receive')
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
      this.sequence = message.identity.sequence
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
