import { textureDiagnostic, type TextureDiagnosticObserver } from './diagnostics'
import { ABGR8888, type AttachmentKey, type Layout, type LocalMediaRecord, type MediaFrame, type TimelineRecord } from '../voice/localMediaProtocol'
import { validateLayoutPair } from '../voice/localMediaState'
import type { ResolvedOutputState } from '../voice/localMediaState'

export type TextureIdentity = Readonly<AttachmentKey & { allocation: bigint, sequence: bigint }>
export type TexturePhase = Readonly<{ originNs: bigint, revision: bigint }>
export type TextureMessage = Readonly<{ identity: TextureIdentity, rowOrigin: number, samplePosition?: bigint }>
export interface TextureImport { release(): void }
/** Structural subset of Electron 40 sharedTexture. This module neither loads
 * Electron nor installs IPC. The host must authenticate submitted()'s sender. */
export interface SharedTextures {
  importSharedTexture(options: {
    textureInfo: { pixelFormat: 'rgba', codedSize: { width: number, height: number },
      visibleRect: { x: number, y: number, width: number, height: number },
      colorSpace: { primaries: 'bt709', transfer: 'srgb', matrix: 'rgb', range: 'full' },
      handle: { nativePixmap: { planes: { fd: number, stride: number, offset: number, size: number }[],
        modifier: string, supportsZeroCopyWebGpuImport: false } } },
    allReferencesReleased(): void,
  }): TextureImport
  sendSharedTexture(options: { frame: unknown, importedSharedTexture: TextureImport }, message: TextureMessage): Promise<void>
}
export interface TextureEvents {
  applied(frame: Readonly<{ identity: TextureIdentity, state: ResolvedOutputState }>): void
  reuse(record: Extract<LocalMediaRecord, { kind: 'reuseAck' }>): void
  pictureApplied?(identity: TextureIdentity): void
  pictureReleased?(record: Extract<TimelineRecord, { kind: 'pictureReleased' }>): void
  failed(error: Error): void
}
const same = (a: TextureIdentity, b: TextureIdentity) => a.sessionId === b.sessionId
  && a.generation === b.generation && a.attachment === b.attachment
  && a.allocation === b.allocation && a.sequence === b.sequence
const errorOf = (value: unknown) => value instanceof Error ? value : new Error(String(value))
const numeric = (value: bigint) => {
  const number = Number(value)
  if (value < 0n || !Number.isSafeInteger(number)) throw new Error('layout value is not representable by Electron')
  return number
}
function signal() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done }); return { promise, resolve } }
type Publication = {
  identity: TextureIdentity,
  media: { kind: 'paired', state: ResolvedOutputState, phase: TexturePhase } | { kind: 'picture', position: bigint },
  imported?: TextureImport, releaseFailure?: Error, sent: boolean, released: boolean, references: boolean,
  receipt?: bigint, applied: boolean, acked: boolean,
  transfer: ReturnType<typeof signal>, retirement: ReturnType<typeof signal>,
}

/** Owns main-process imports, NOT the allocation descriptor. Caller retains the
 * borrowed FD and joins close() before native connection retirement. Submission
 * is healthy renderer GPU-copy/draw work, never presentation or acoustics. */
export class TextureOutput {
  private readonly target: AttachmentKey
  private readonly bindings = new Map<bigint, { layout: Readonly<Layout>, fd: number }>()
  private publications = new Map<bigint, Publication>()
  private lastSequence = 0n
  private appliedSequence = 0n
  private healthy = true
  private closing = false
  private closeAttempt?: Promise<void>

  constructor(target: AttachmentKey, bindings: readonly [{ layout: Layout, fd: number }, { layout: Layout, fd: number }],
    private frame: unknown, private textures: SharedTextures, private events: TextureEvents,
    private diagnostics?: TextureDiagnosticObserver, private monotonicNs?: () => bigint) {
    validateLayoutPair(bindings[0].layout, bindings[1].layout)
    for (const { layout, fd } of bindings) {
    if (!Number.isInteger(fd) || fd < 0 || layout.allocation <= 0n || layout.fourcc !== ABGR8888
      || layout.colorSpace !== 1 || ![1, 2].includes(layout.rowOrigin)
      || !Number.isInteger(layout.width) || layout.width <= 0 || layout.width > 0x7fffffff
      || !Number.isInteger(layout.height) || layout.height <= 0 || layout.height > 0x7fffffff
      || layout.stride > 0xffffffffn
      || layout.stride < BigInt(layout.width) * 4n
      || layout.offset + BigInt(layout.height - 1) * layout.stride + BigInt(layout.width) * 4n > layout.extent) {
      throw new Error('unsupported texture allocation')
    }
    for (const value of [layout.stride, layout.offset, layout.extent]) numeric(value)
    this.bindings.set(layout.allocation, { layout: Object.freeze({ ...layout }), fd })
    }
    this.target = Object.freeze({ ...target })
  }

  async publish(frame: MediaFrame, state: ResolvedOutputState, phase: TexturePhase): Promise<void> {
    return this.transfer(frame, { kind: 'paired', state: Object.freeze({ ...state }), phase: Object.freeze({ ...phase }) })
  }

  publishPicture(picture: Extract<TimelineRecord, { kind: 'picture' }>): Promise<void> {
    if (!this.events.pictureApplied || !this.events.pictureReleased) throw new Error('missing timeline picture owner')
    return this.transfer(picture, { kind: 'picture', position: picture.samplePosition })
  }

  private async transfer(frame: Pick<MediaFrame, 'allocation' | 'sequence'>, media: Publication['media']) {
    if (!this.healthy || this.closing) throw new Error('texture output closed')
    const binding = this.bindings.get(frame.allocation)
    if (!binding || this.publications.has(frame.allocation) || frame.sequence !== this.lastSequence + 1n) {
      const error = new Error('unmatched or overlapping texture publication'); this.fail(error); throw error
    }
    const { layout, fd } = binding
    const identity = Object.freeze({ ...this.target, allocation: frame.allocation, sequence: frame.sequence })
    const publication: Publication = { identity, media,
      sent: false, released: false, references: false, applied: false, acked: false, transfer: signal(), retirement: signal() }
    this.publications.set(frame.allocation, publication); this.lastSequence = frame.sequence
    let failure: Error | undefined
    try {
      textureDiagnostic(this.diagnostics, 'import.begin', identity, {}, this.monotonicNs)
      publication.imported = this.textures.importSharedTexture({ textureInfo: {
        pixelFormat: 'rgba', codedSize: { width: layout.width, height: layout.height },
        visibleRect: { x: 0, y: 0, width: layout.width, height: layout.height },
        colorSpace: { primaries: 'bt709', transfer: 'srgb', matrix: 'rgb', range: 'full' },
        handle: { nativePixmap: { planes: [{ fd, stride: numeric(layout.stride),
          offset: numeric(layout.offset), size: numeric(layout.extent) }],
          modifier: layout.modifier.toString(), supportsZeroCopyWebGpuImport: false } },
      }, allReferencesReleased: () => {
        if (publication.references) { this.fail(new Error('duplicate all-reference release')); return }
        publication.references = true; publication.retirement.resolve()
        textureDiagnostic(this.diagnostics, 'references.released', identity, {}, this.monotonicNs)
        this.progress(publication)
      } })
      textureDiagnostic(this.diagnostics, 'import.end', identity, {}, this.monotonicNs)
      textureDiagnostic(this.diagnostics, 'transfer.begin', identity, {}, this.monotonicNs)
      await this.textures.sendSharedTexture({ frame: this.frame, importedSharedTexture: publication.imported },
        Object.freeze({ identity, rowOrigin: layout.rowOrigin, ...(media.kind === 'picture' && { samplePosition: media.position }) }))
      textureDiagnostic(this.diagnostics, 'transfer.end', identity, {}, this.monotonicNs)
      publication.sent = true
    } catch (error) { failure = errorOf(error); this.fail(failure) }
    // Failed transfer is cleanup, not permission to reuse. Never release main's
    // import while send is still using it; close joins this same transfer.
    try {
      if (publication.imported) this.release(publication)
      else { publication.references = true; publication.retirement.resolve() }
    } catch (error) { failure ??= errorOf(error); this.fail(errorOf(error)) }
    publication.transfer.resolve()
    this.progress(publication)
    if (failure) throw failure
  }

  /** Called only by the authenticated current main-frame IPC receiver, stamped
   * with native CLOCK_MONOTONIC at receipt, not renderer/producer clocks. */
  submitted(identity: TextureIdentity, ok: boolean, receiptNs: bigint): void {
    if (!this.healthy || this.closing) return
    const publication = this.publications.get(identity.allocation)
    if (!publication || !same(identity, publication.identity) || ok !== true
      || typeof receiptNs !== 'bigint' || receiptNs <= 0n || publication.receipt !== undefined) {
      this.fail(new Error('unmatched or unhealthy texture submission')); return
    }
    publication.receipt = receiptNs; this.progress(publication)
  }

  retiredUnseen(identity: TextureIdentity): void {
    if (!this.healthy || this.closing) return
    const publication = this.publications.get(identity.allocation)
    if (!publication || publication.media.kind !== 'picture' || !same(identity, publication.identity) || publication.receipt !== undefined) {
      this.fail(new Error('unmatched picture retirement')); return
    }
    publication.receipt = 0n
    this.progress(publication)
  }

  /** Fence first. Real import/reference retirement is still required; stopping
   * or releasing alone never produces applied/reuse. No timeout or retry loop. */
  close(): Promise<void> {
    if (this.closeAttempt) return this.closeAttempt
    this.closing = true; this.healthy = false
    const attempt = this.retire()
    this.closeAttempt = attempt
    void attempt.then(() => { if (this.closeAttempt === attempt) this.closeAttempt = undefined },
      () => { if (this.closeAttempt === attempt) this.closeAttempt = undefined })
    return attempt
  }

  private async retire(): Promise<void> {
    let failure: unknown
    await Promise.all([...this.publications.values()].map(async publication => {
      const retry = publication.releaseFailure
      try {
        await publication.transfer.promise
        if (publication.releaseFailure && !retry) throw publication.releaseFailure
        if (publication.imported && !publication.released) this.release(publication)
        await publication.retirement.promise
        if (this.publications.get(publication.identity.allocation) === publication) this.publications.delete(publication.identity.allocation)
      } catch (error) { failure ??= error }
    }))
    if (failure) throw failure
  }

  private release(publication: Publication) {
    try {
      publication.imported!.release(); publication.released = true; publication.releaseFailure = undefined
      textureDiagnostic(this.diagnostics, 'main.release.complete', publication.identity, {}, this.monotonicNs)
    }
    catch (error) { publication.releaseFailure = errorOf(error); throw error }
  }
  private fail(error: Error) {
    if (!this.healthy) return
    this.healthy = false
    try { this.events.failed(error) } catch { /* observer cannot authorize reuse */ }
  }
  private progress(publication: Publication) {
    if (!this.healthy || this.closing || this.publications.get(publication.identity.allocation) !== publication) return
    try {
      if (publication.media.kind === 'picture') {
        if (!publication.sent || !publication.released || publication.receipt === undefined) return
        if (!publication.applied && publication.receipt > 0n) {
          publication.applied = true
          textureDiagnostic(this.diagnostics, 'picture.applied', publication.identity, {}, this.monotonicNs)
          this.events.pictureApplied!(publication.identity)
        }
        if (this.healthy && !this.closing && publication.references && !publication.acked) {
          publication.acked = true
          this.publications.delete(publication.identity.allocation)
          this.events.pictureReleased!({ kind: 'pictureReleased', target: this.target, allocation: publication.identity.allocation,
            sequence: publication.identity.sequence, submissionReceiptNs: publication.receipt })
        }
        return
      }
      // Transfer completions can race; paired output observations cannot overtake.
      while (this.healthy && !this.closing) {
        const next = [...this.publications.values()].find(item => item.identity.sequence === this.appliedSequence + 1n)
        if (!next || next.media.kind !== 'paired' || !next.sent || !next.released || next.receipt === undefined) break
        next.applied = true; this.appliedSequence = next.identity.sequence
        this.events.applied(Object.freeze({ identity: next.identity, state: next.media.state }))
      }
      for (const owned of [...this.publications.values()]) {
        if (!this.healthy || this.closing) return
        if (owned.media.kind !== 'paired' || !owned.applied || !owned.references || owned.acked) continue
        owned.acked = true
        // Free only this allocation. The other may still be retained by GPU.
        this.publications.delete(owned.identity.allocation)
        textureDiagnostic(this.diagnostics, 'reuse.send.begin', owned.identity, {}, this.monotonicNs)
        this.events.reuse({ kind: 'reuseAck', target: this.target, sequence: owned.identity.sequence,
          allocation: owned.identity.allocation, submissionReceiptNs: owned.receipt!,
          phaseOriginNs: owned.media.phase.originNs, phaseRevision: owned.media.phase.revision,
          phaseEffectiveFrame: owned.identity.sequence })
        textureDiagnostic(this.diagnostics, 'reuse.send.end', owned.identity, {}, this.monotonicNs)
      }
    } catch (error) { this.fail(errorOf(error)) }
  }
}
