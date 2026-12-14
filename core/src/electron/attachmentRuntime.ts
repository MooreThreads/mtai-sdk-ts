import type { Worker } from 'node:worker_threads'
import { TimelineWorkerHost } from './timelineWorkerHost'
import { textureDiagnostic, type TextureDiagnosticObserver } from './diagnostics'
import type { AvatarAttachment, AvatarMediaEvent } from '../voice/avatarMediaHost'
import { decodeLocalMedia, encodeLocalMedia, type AttachmentKey, type Layout } from '../voice/localMediaProtocol'
import { validateLayoutPair } from '../voice/localMediaState'
import { TextureOutput, type SharedTextures, type TextureIdentity } from './mainTexture'

export interface AllocationLease { readonly fd: number, close(): void }
export interface NativeConnection {
  finish?(): Promise<'sent' | 'peerGone'>
  offerAllocation?(token: string, allocation: bigint): void
  retainAllocation(allocation: bigint): AllocationLease
  acceptLayout(allocation: bigint): void
  sendControl(wire: Uint8Array): void
  close(): Promise<void>
}
export type ConnectionEvent = { type: 'layout', wire: Uint8Array, fd?: number }
  | { type: 'attached' | 'eos' | 'peerEnded' }
  | { type: 'audio' | 'picture', wire: Uint8Array }
  | { type: 'eligible', frame: Uint8Array, state: Uint8Array, originNs: bigint, revision: bigint }
  | { type: 'failed', message: string }
export interface NativePlayback {
  submitAudio?(wire: Uint8Array): void
  submitEligible(frame: Uint8Array, state: Uint8Array): void
  stop(session: string, generation: string, attachment: string, turn: string): Promise<void>
  end(): void
  close(): Promise<void>
}
export interface AvatarNative {
  readonly localMediaVersion?: 2 | 3
  claimAllocation?(token: string, allocation: bigint): AllocationLease
  createConnection(path: string, attach: Uint8Array, callback: (event: ConnectionEvent) => void, version?: 2 | 3): NativeConnection
  createPlayback(layouts: readonly [Uint8Array, Uint8Array], callback: (event: { type: string, message?: string,
    samplePosition?: bigint, observedNs?: bigint, valid?: boolean }) => void, version?: 2 | 3): NativePlayback
  monotonicNs(): bigint
}
export interface TextureDestination {
  readonly frame: unknown
  /** Establish the actual receiver/context before the import acceptance probe. */
  prepare(target: AttachmentKey, layouts: readonly [Layout, Layout], version?: 2 | 3): Promise<void>
  outputPosition?(target: AttachmentKey, samplePosition: bigint, valid: boolean, observedNs?: bigint): void
  accepted(target: AttachmentKey, allocation: bigint): Promise<void>
  retire(target: AttachmentKey): Promise<void>
}
const buffer = (value: Uint8Array) => Buffer.isBuffer(value) ? value : Buffer.from(value)
const errorOf = (error: unknown) => error instanceof Error ? error : new Error(String(error))
function deferred() {
  let resolve!: () => void, reject!: (error: Error) => void
  const promise = new Promise<void>((a, b) => { resolve = a; reject = b })
  return { promise, resolve, reject }
}

/** One canonical attachment owns readiness, paired dispatch and retirement.
 * Native connection is the sole resolver/B clock. No rendering or device time
 * is inferred from STATE, EOS, PCM completion, or reference release alone. */
export class AttachmentRuntime {
  private readonly version: 2 | 3
  private target: AttachmentKey
  private connection?: NativeConnection
  private playback?: NativePlayback
  private allocations = new Map<bigint, { layout: Layout, wire: Uint8Array, lease: AllocationLease }>()
  private texture?: TextureOutput
  private ready = deferred()
  private preparation: Promise<void> = Promise.resolve()
  private closing = false
  private closeAttempt?: Promise<void>
  private preparationImport?: ReturnType<SharedTextures['importSharedTexture']>
  private audioAcceptance?: ReturnType<typeof deferred>
  private v3AudioReady?: ReturnType<typeof deferred>
  private preparationReferences?: ReturnType<typeof deferred>
  private textureRetirement?: Promise<void>
  private pendingStops = new Map<string, ReturnType<typeof deferred>>()

  constructor(readonly attachment: AvatarAttachment, private socketPath: string,
    private native: AvatarNative, private textures: SharedTextures, private destination: TextureDestination,
    private emit: (event: AvatarMediaEvent) => void, private diagnostics?: TextureDiagnosticObserver,
    private nativeAddonPath?: string, private onEnd?: () => void,
    private claimPrewarmedWorker?: () => Worker | undefined) {
    this.version = attachment.localMediaVersion ?? 2
    if (this.version === 3 && native.localMediaVersion !== 3) throw new Error('native timeline playback unavailable')
    this.target = Object.freeze({ sessionId: attachment.dh2dSessionId, generation: attachment.generation, attachment: attachment.attachment })
  }

  attach(): Promise<void> {
    if (this.connection || this.closing) return Promise.reject(new Error('attachment already started or retired'))
    try {
      if (this.version === 3) {
        if (!this.nativeAddonPath || !this.native.claimAllocation || !this.destination.outputPosition)
          throw new Error('timeline audio worker unavailable')
        this.v3AudioReady = deferred()
        void this.v3AudioReady.promise.catch(() => {})
        this.audioAcceptance = this.v3AudioReady
        this.connection = new TimelineWorkerHost(this.socketPath, this.nativeAddonPath, this.target,
          this.native.claimAllocation, event => {
            if (this.closing) return
            try {
              if (event.type === 'position') this.destination.outputPosition!(this.target, event.samplePosition, event.valid, event.observedNs)
              else if (event.type === 'audioReady') this.v3AudioReady?.resolve()
              else if (event.type === 'ended') this.onEnd?.()
              else this.receive(event)
            } catch (error) { this.fail(errorOf(error)) }
          }, this.claimPrewarmedWorker?.())
      } else {
        const request = encodeLocalMedia({ kind: 'attach', target: this.target })
        this.connection = this.native.createConnection(this.socketPath, buffer(request), event => this.receive(event), 2)
      }
    } catch (error) { this.fail(errorOf(error)) }
    return this.ready.promise
  }

  submitted(identity: TextureIdentity, ok: boolean): void {
    if (!this.closing && this.texture) {
      const receiptNs = this.native.monotonicNs()
      if (this.diagnostics) textureDiagnostic(this.diagnostics, 'submission.receipt', identity, { monotonicNs: receiptNs.toString() })
      this.texture.submitted(identity, ok, receiptNs)
    }
  }
  retiredUnseen(identity: TextureIdentity): void {
    if (!this.closing) this.texture?.retiredUnseen(identity)
  }
  async stop(turn?: string): Promise<void> {
    if (this.closing || this.version === 3) return
    // Missing identity is normalized/captured by the portable conversation.
    // Never turn a scoped stop into an attachment-global flush.
    if (!turn) return
    if (this.playback) return this.playback.stop(this.target.sessionId, this.target.generation, this.target.attachment, turn)
    let pending = this.pendingStops.get(turn)
    if (!pending) { pending = deferred(); void pending.promise.catch(() => {}); this.pendingStops.set(turn, pending) }
    return pending.promise
  }
  close(): Promise<void> {
    if (this.closeAttempt) return this.closeAttempt
    this.closing = true; this.audioAcceptance?.reject(new Error('attachment retired')); this.ready.reject(new Error('attachment retired'))
    // Fence publication synchronously, before receiver/socket retirement yields.
    if (!this.textureRetirement) this.textureRetirement = this.texture?.close()
    void this.textureRetirement?.catch(() => {})
    for (const pending of this.pendingStops.values()) pending.reject(new Error('attachment retired'))
    this.pendingStops.clear()
    const attempt = this.retire(); this.closeAttempt = attempt
    void attempt.then(() => { if (this.closeAttempt === attempt) this.closeAttempt = undefined },
      () => { if (this.closeAttempt === attempt) this.closeAttempt = undefined })
    return attempt
  }

  private receive(event: ConnectionEvent) {
    if (this.closing) return
    try {
      switch (event.type) {
        case 'layout': {
          const layout = this.version === 3 ? decodeLocalMedia(event.wire, 3) : decodeLocalMedia(event.wire)
          if (layout.kind !== 'layout' || this.allocations.has(layout.allocation) || this.allocations.size === 2) throw new Error('duplicate or extra layout')
          const lease = this.connection!.retainAllocation(layout.allocation)
          this.allocations.set(layout.allocation, { layout, wire: buffer(event.wire), lease })
          if (this.allocations.size === 2) {
            const pair = [...this.allocations.values()]
            validateLayoutPair(pair[0].layout, pair[1].layout)
            this.preparation = this.prepare()
            void this.preparation.catch(error => this.fail(errorOf(error)))
          }
          break
        }
        case 'attached': this.ready.resolve(); break
        case 'audio': throw new Error('unexpected window audio dispatch')
        case 'picture': {
          const picture = decodeLocalMedia(event.wire, 3)
          if (this.version !== 3 || picture.kind !== 'picture' || !this.texture) throw new Error('timeline picture before preparation')
          if (this.diagnostics) textureDiagnostic(this.diagnostics, 'picture.received',
            { ...this.target, allocation: picture.allocation, sequence: picture.sequence },
            { samplePosition: picture.samplePosition.toString() }, () => this.native.monotonicNs())
          void this.texture.publishPicture(picture).catch(error => this.fail(errorOf(error)))
          break
        }
        case 'eligible': {
          const frame = decodeLocalMedia(event.frame), state = decodeLocalMedia(event.state)
          if (frame.kind !== 'frame' || state.kind !== 'state' || state.effectiveFrame !== frame.sequence || !this.texture || !this.playback) throw new Error('eligible output without prepared attachment')
          if (this.diagnostics) {
            try {
              textureDiagnostic(this.diagnostics, 'eligible', { ...this.target, allocation: frame.allocation, sequence: frame.sequence }, {
                monotonicNs: this.native.monotonicNs().toString(), rendererFrame: frame.rendererFrame.toString(),
                producedNs: frame.producedNs.toString(), sampleStart: frame.sampleStart.toString(), sampleCount: frame.sampleCount.toString(),
                turnId: state.turnId ?? '', audioActive: state.audioActive,
                phaseOriginNs: event.originNs.toString(), phaseRevision: event.revision.toString(),
              })
            } catch { /* Diagnostics never fail paired output dispatch. */ }
          }
          // One native B callback dispatches both. No JS scheduling gate.
          this.playback.submitEligible(buffer(event.frame), buffer(event.state))
          void this.texture.publish(frame, { turnId: state.turnId, audioActive: state.audioActive },
            { originNs: event.originNs, revision: event.revision }).catch(error => this.fail(errorOf(error)))
          break
        }
        case 'eos': this.playback?.end(); break
        case 'failed': this.fail(new Error(event.message)); break
      }
    } catch (error) { this.fail(errorOf(error)) }
  }

  private async prepare() {
    const pair = [...this.allocations.values()]
    const layouts: [Layout, Layout] = [pair[0].layout, pair[1].layout]
    const audio = this.version === 3 && this.v3AudioReady ? this.v3AudioReady : deferred()
    this.audioAcceptance = audio
    // Native construction can throw before Promise.all installs its handlers.
    // Observe cancellation/failure now; preparation still reports the original
    // factory error, and successful construction joins audio acceptance below.
    void audio.promise.catch(() => {})
    if (this.version !== 3) {
      this.playback = this.native.createPlayback([buffer(pair[0].wire), buffer(pair[1].wire)], event => {
        if (this.closing) return
        if (event.type === 'audioReady') audio.resolve()
        if (event.type === 'failed') { const error = new Error(event.message ?? 'avatar audio failed'); audio.reject(error); this.fail(error) }
      }, this.version)
    }
    const prepareReceiver = () => {
      if (this.closing) throw new Error('attachment retired')
      return this.destination.prepare(this.target, layouts, this.version)
    }
    if (this.version === 3) {
      // Overlap worker PipeWire audioReady with renderer WebGL prepare + 2x SharedTexture bootstrap.
      await Promise.resolve().then(prepareReceiver)
    } else {
      // Install both waits before awaiting either, avoiding an unhandled audio
      // failure while the receiver's actual graphics preparation is in progress.
      await Promise.all([audio.promise, Promise.resolve().then(prepareReceiver)])
    }
    if (this.closing) return
    // An import-only bootstrap validates the real exported allocation/receiver
    // independently of FRAME1. It neither copies unproduced pixels nor anchors
    // B, produces a turn observation, or authorizes REUSE_ACK.
    const output = new TextureOutput(this.target, [
      { layout: layouts[0], fd: pair[0].lease.fd }, { layout: layouts[1], fd: pair[1].lease.fd },
    ], this.destination.frame, this.textures, {
      applied: value => { if (!this.closing) this.emit({ type: 'frameApplied', generation: this.target.generation, sequence: value.identity.sequence,
        turnId: value.state.turnId ?? undefined, audioActive: value.state.audioActive }) },
      pictureApplied: identity => this.emit({ type: 'pictureApplied', generation: this.target.generation, sequence: identity.sequence }),
      pictureReleased: record => this.connection!.sendControl(buffer(encodeLocalMedia(record, 3))),
      reuse: record => this.connection!.sendControl(buffer(encodeLocalMedia(record))),
      failed: error => this.fail(error),
    }, this.diagnostics, () => this.native.monotonicNs())
    this.texture = output
    // TextureOutput validates Electron representation. Bootstrap uses the same
    // exact layout; rowOrigin remains explicit rather than relabeling pixels.
    for (const owned of pair) {
    if (this.closing) return
    const layout = owned.layout
    const references = deferred(); this.preparationReferences = references
    this.preparationImport = undefined
    try { this.preparationImport = this.textures.importSharedTexture({ textureInfo: {
      pixelFormat: 'rgba', codedSize: { width: layout.width, height: layout.height },
      visibleRect: { x: 0, y: 0, width: layout.width, height: layout.height },
      colorSpace: { primaries: 'bt709', transfer: 'srgb', matrix: 'rgb', range: 'full' },
      handle: { nativePixmap: { planes: [{ fd: owned.lease.fd, stride: Number(layout.stride), offset: Number(layout.offset), size: Number(layout.extent) }],
        modifier: layout.modifier.toString(), supportsZeroCopyWebGpuImport: false } },
    }, allReferencesReleased: () => references.resolve() }) }
    catch (error) { references.resolve(); throw error }
    const accepted = this.destination.accepted(this.target, layout.allocation)
    try {
      const imported = this.preparationImport
      const sent = Promise.resolve().then(() => this.textures.sendSharedTexture({ frame: this.destination.frame, importedSharedTexture: imported },
        { identity: { ...this.target, allocation: layout.allocation, sequence: 0n }, rowOrigin: layout.rowOrigin }))
      try { await Promise.all([sent, accepted]) }
      finally { await Promise.allSettled([sent]) }
    }
    finally { this.preparationImport.release(); this.preparationImport = undefined }
    await references.promise
    }
    if (this.version === 3) {
      await audio.promise
    }
    if (this.closing) return
    // No FRAME can be accepted until READY. Carry stop debt into the actual
    // native owner, including accepted work retained across media reattachment.
    const stops = [...this.pendingStops]
    await Promise.all(stops.map(async ([turn, pending]) => {
      try {
        await this.playback!.stop(this.target.sessionId, this.target.generation, this.target.attachment, turn)
        pending.resolve()
      } catch (error) { pending.reject(errorOf(error)); throw error }
      finally { if (this.pendingStops.get(turn) === pending) this.pendingStops.delete(turn) }
    }))
    if (!this.closing) for (const item of pair) this.connection!.acceptLayout(item.layout.allocation)
  }

  private fail(error: Error) {
    if (this.closing) return
    this.closing = true; this.audioAcceptance?.reject(error); this.ready.reject(error)
    try { this.emit({ type: 'failed', generation: this.target.generation, error }) } finally {
      // Failure starts one owned cleanup attempt. Rejection is reported, not
      // converted into a successful close or retried automatically.
      void this.close().catch(() => {})
    }
  }
  private async retire() {
    // Cancel audio immediately, including pending format negotiation. GPU
    // preparation/reference work remains joined independently of socket close.
    const results = Promise.allSettled([this.playback?.close(), this.connection?.close()])
    let failure: unknown
    try { await this.destination.retire(this.target) } catch (error) { failure = error }
    try { await this.preparation } catch { /* original preparation failure reported */ }
    try { if (this.preparationImport) { this.preparationImport.release(); this.preparationImport = undefined } } catch (error) { failure ??= error }
    if (!this.preparationImport) await this.preparationReferences?.promise
    try { await (this.textureRetirement ?? this.texture?.close()) } catch (error) { failure ??= error }
    for (const result of await results) if (result.status === 'rejected') failure ??= result.reason
    if (failure) throw failure
    for (const owned of this.allocations.values()) owned.lease.close()
    this.allocations.clear()
  }
}
