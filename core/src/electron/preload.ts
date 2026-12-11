import { chromiumTextureDiagnostics, textureDiagnostic, type TextureDiagnosticObserver } from './diagnostics'
import { notifySubscriber } from '../events'
import type { AvatarMediaEvent } from '../voice/avatarMediaHost'
import type { AvatarBridge } from '../voice/avatarBridge'
import type { AttachmentKey, Layout } from '../voice/localMediaProtocol'
import type { TextureIdentity, TextureMessage } from './mainTexture'
import { TextureReceiver, type ImportedVideo } from './textureReceiver'
import { WebGLCover } from './webglCover'

/** SDK-owned channels, not an unrestricted page-to-native API. */
export const avatarChannels = Object.freeze({ bridgeChallenge: 'mtai:avatar:bridge-challenge', bridgeReady: 'mtai:avatar:bridge-ready', prepare: 'mtai:avatar:prepare', retire: 'mtai:avatar:retire',
  prepared: 'mtai:avatar:prepared', disposed: 'mtai:avatar:disposed', accepted: 'mtai:avatar:accepted', retired: 'mtai:avatar:retired', submitted: 'mtai:avatar:submitted', failed: 'mtai:avatar:failed',
  unseen: 'mtai:avatar:unseen', position: 'mtai:avatar:position', visibility: 'mtai:avatar:visibility', contextRestored: 'mtai:avatar:context-restored' })
export type PrepareAvatar = { target: AttachmentKey, layouts: readonly [Layout, Layout], version?: 2 | 3 }
export interface PreloadPorts {
  diagnostics?: TextureDiagnosticObserver
  monotonicNs?: () => bigint
  ipc: { on(channel: string, listener: (event: unknown, payload: any) => void): void,
    removeListener(channel: string, listener: (event: unknown, payload: any) => void): void,
    send(channel: string, payload: unknown): void }
  sharedTexture: { setSharedTextureReceiver(callback: (data: { importedSharedTexture: ImportedVideo }, message: TextureMessage) => Promise<void>): void }
}
function installWindowBridge() {
  const { ipcRenderer, contextBridge } = require('electron')
  let canvas: HTMLCanvasElement | undefined
  let receiver: { resize(width: number, height: number): void, dispose(): Promise<void> } | undefined
  let observer: ResizeObserver | undefined
  let avatarId: string | undefined, attachmentAvatar: string | undefined, generation: string | undefined
  const listeners = new Set<(event: AvatarMediaEvent) => void>()
  const ensureCanvas = () => {
    if (!canvas) {
      canvas = document.createElement('canvas')
      canvas.style.cssText = 'width:100%;height:100%;object-fit:contain;visibility:hidden;background:#1e1e1e'
    }
    return canvas
  }
  const bridge: AvatarBridge = {
    attach(target) {
      generation = target.generation; attachmentAvatar = target.avatarId
      if (!receiver) receiver = installAvatarBridge(ensureCanvas())
      return ipcRenderer.invoke('mtai:avatar:control', { operation: 'attach', target })
    },
    stop(request) { return ipcRenderer.invoke('mtai:avatar:control', { operation: 'stop', request }) },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    async dispose() { observer?.disconnect(); observer = undefined; await receiver?.dispose(); receiver = undefined; canvas?.remove(); canvas = undefined },
    mount(selector, nextAvatar) {
      const parent = document.querySelector(selector)
      if (!parent) throw new Error('avatar presentation slot unavailable')
      // The receiver may initialize before the visible slot mounts. Remounting
      // moves the same canvas, retaining its independent same-avatar cover.
      const element = ensureCanvas()
      if (avatarId !== undefined && avatarId !== nextAvatar) element.style.visibility = 'hidden'
      avatarId = nextAvatar; parent.appendChild(element)
      observer?.disconnect()
      observer = new ResizeObserver(entries => {
        const size = entries[0]?.contentRect
        if (size && size.width > 0 && size.height > 0) receiver?.resize(Math.round(size.width), Math.round(size.height))
      })
      observer.observe(parent)
    },
    unmount() { observer?.disconnect(); observer = undefined; canvas?.remove() },
  }
  ipcRenderer.on('mtai:avatar:event', (_event: unknown, value: AvatarMediaEvent & { message?: string }) => {
    if (value.generation !== generation) return
    if ((value.type === 'frameApplied' || value.type === 'pictureApplied') && canvas && (avatarId === undefined || avatarId === attachmentAvatar)) canvas.style.visibility = 'visible'
    const event: AvatarMediaEvent = value.type === 'failed' ? { ...value, error: new Error(value.message ?? 'avatar media failed') } : value
    for (const listener of [...listeners]) notifySubscriber(listener, event)
  })
  ipcRenderer.on(avatarChannels.bridgeChallenge, (_event: unknown, token: string) => ipcRenderer.send(avatarChannels.bridgeReady, token))
  contextBridge.exposeInMainWorld('mtaiAvatar', bridge)
  ipcRenderer.send(avatarChannels.bridgeReady)
}

const NS_PER_SECOND = 1_000_000_000n
type PositionAnchor = { readonly samplePosition: bigint, readonly observedNs?: bigint }
const same = (a: AttachmentKey, b: AttachmentKey) => a.sessionId === b.sessionId && a.generation === b.generation && a.attachment === b.attachment

/** Extrapolate the confirmed PipeWire playout sample across rAF ticks between
 * discrete audio quanta using the shared CLOCK_MONOTONIC domain. Startup
 * pre-roll (samplePosition === 0n) stays anchored until real audio advances. */
function extrapolateSamplePosition(
  anchor: PositionAnchor,
  sampleRate: number | undefined,
  monotonicNs: (() => bigint) | undefined,
): bigint {
  if (anchor.samplePosition <= 0n || anchor.observedNs === undefined || !monotonicNs
      || sampleRate === undefined || !Number.isSafeInteger(sampleRate) || sampleRate <= 0) {
    return anchor.samplePosition
  }
  const elapsedNs = monotonicNs() - anchor.observedNs
  if (elapsedNs <= 0n) return anchor.samplePosition
  return anchor.samplePosition + (elapsedNs * BigInt(sampleRate)) / NS_PER_SECOND
}

/** Actual preload registration. The canvas is SDK-owned in the existing media
 * slot; it can be hidden/offDOM and never gates capture/conversation on show. */
export function installAvatarBridge(canvas: HTMLCanvasElement, input?: PreloadPorts): { resize(width: number, height: number): void, dispose(): Promise<void> }
export function installAvatarBridge(): void
export function installAvatarBridge(canvas?: HTMLCanvasElement, input?: PreloadPorts) {
  if (!canvas) { installWindowBridge(); return }
  const electron = input ? undefined : require('electron')
  const ports: PreloadPorts = input ?? { ipc: electron.ipcRenderer, sharedTexture: electron.sharedTexture }
  const diagnostics = ports.diagnostics ?? (!input ? chromiumTextureDiagnostics(process.env.MTAI_TEXTURE_TRACE === '1') : undefined)
  const monotonicNs: (() => bigint) | undefined = ports.monotonicNs
    ?? (typeof process !== 'undefined' && typeof process.hrtime?.bigint === 'function'
      ? () => process.hrtime.bigint()
      : undefined)
  let graphicsFailure: Error | undefined
  const makeCover = () => new WebGLCover(canvas, error => { graphicsFailure = error; fail(error) }, diagnostics)
  let cover = makeCover()
  let receiver: TextureReceiver | undefined, prepared: PrepareAvatar | undefined, disposed = false
  let layout: Layout | undefined
  let refreshId: number | undefined, positionAnchor: PositionAnchor | undefined
  let windowHidden = false
  const isHidden = () => (typeof document !== 'undefined' && document.hidden === true) || windowHidden
  const visibility = (_event: unknown, value: { hidden?: boolean }) => {
    windowHidden = value?.hidden === true
    if (windowHidden && prepared?.version === 3 && positionAnchor !== undefined && receiver && !disposed && !retirement) {
      receiver.retireOverdue(positionAnchor.samplePosition)
    }
  }
  const refresh = () => {
    refreshId = undefined
    if (!receiver || disposed || retirement) return
    if (positionAnchor !== undefined) {
      receiver.refresh(extrapolateSamplePosition(positionAnchor, prepared?.layouts[0].sampleRate, monotonicNs))
    }
    refreshId = requestAnimationFrame(refresh)
  }
  const position = (_event: unknown, value: { target: AttachmentKey, samplePosition: bigint, valid: boolean, observedNs?: bigint }) => {
    if (disposed || retirement || prepared?.version !== 3 || !same(value.target, prepared.target)) return
    if (!value.valid) {
      positionAnchor = undefined
      return
    }
    const observedNs = typeof value.observedNs === 'bigint' && value.observedNs > 0n ? value.observedNs : undefined
    if (observedNs !== undefined && positionAnchor?.observedNs !== undefined
        && (observedNs < positionAnchor.observedNs
          || (observedNs === positionAnchor.observedNs && value.samplePosition < positionAnchor.samplePosition))) {
      return
    }
    positionAnchor = { samplePosition: value.samplePosition, observedNs }
    if (isHidden() && receiver) {
      receiver.retireOverdue(positionAnchor.samplePosition)
    }
  }
  let graphicsTarget: AttachmentKey | undefined
  let contextLost = false
  let retirement: Promise<void> | undefined
  const onContextLost = (event: Event) => {
    event.preventDefault()
    contextLost = true
  }
  const onContextRestored = () => {
    if (!contextLost) return
    contextLost = false
    if (graphicsTarget) ports.ipc.send(avatarChannels.contextRestored, { target: graphicsTarget })
  }
  canvas.addEventListener('webglcontextlost', onContextLost)
  canvas.addEventListener('webglcontextrestored', onContextRestored)
  const fail = (error: Error, retirementFailed = false) => {
    if (prepared && !disposed) ports.ipc.send(avatarChannels.failed, { target: prepared.target, message: error.message, retirementFailed })
  }
  const prepare = (_event: unknown, value: PrepareAvatar) => {
    if (disposed) return
    if (receiver) { fail(new Error('avatar receiver replacement requires joined retirement')); return }
    retirement = undefined
    positionAnchor = undefined
    prepared = value; layout = value.layouts[0]
    // Retiring the receiver leaves the canvas in place. If a device or manual
    // retry reaches prepare before restoration, the new target owns the loss.
    graphicsTarget = value.target
    try {
      if (contextLost) throw new Error('avatar WebGL context lost')
      if (graphicsFailure) { cover.dispose(); cover = makeCover(); graphicsFailure = undefined }
      cover.checkReady(); cover.resize(value.layouts[0].width, value.layouts[0].height)
    }
    catch (error) { graphicsFailure = error instanceof Error ? error : new Error(String(error)); fail(graphicsFailure); return }
    receiver = new TextureReceiver(value.target, value.layouts, cover, {
      submitted: identity => ports.ipc.send(avatarChannels.submitted, { identity, ok: true }), failed: fail,
      retiredUnseen: identity => ports.ipc.send(avatarChannels.unseen, { identity }),
    }, diagnostics, value.version)
    if (value.version === 3) refreshId = requestAnimationFrame(refresh)
    ports.ipc.send(avatarChannels.prepared, { target: value.target })
  }
  const closeReceiver = () => {
    if (retirement) return retirement
    if (refreshId !== undefined) cancelAnimationFrame(refreshId)
    refreshId = undefined; positionAnchor = undefined
    const owned = receiver
    retirement = Promise.resolve().then(async () => {
      await owned?.close()
      if (receiver === owned) { receiver = undefined; prepared = undefined }
    })
    return retirement
  }
  const retire = (_event: unknown, target: AttachmentKey) => {
    if (!prepared || !same(target, prepared.target)) { ports.ipc.send(avatarChannels.retired, { target }); return }
    void closeReceiver().then(() => ports.ipc.send(avatarChannels.retired, { target })).catch(error => fail(error, true))
  }
  ports.ipc.on(avatarChannels.position, position)
  ports.ipc.on(avatarChannels.visibility, visibility)
  ports.ipc.on(avatarChannels.prepare, prepare); ports.ipc.on(avatarChannels.retire, retire)
  ports.sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture }, message) => {
    if (message.identity.sequence !== 0n) textureDiagnostic(diagnostics, 'receiver.entry', message.identity)
    if (!prepared || disposed || !same(message.identity, prepared.target)) { importedSharedTexture.release(); return }
    if (message.identity.sequence === 0n) {
      // Actual allocation import acceptance, not FRAME1 or a healthy playback
      // observation. Do not copy unproduced pixels or advance receiver sequence.
      if (!receiver) { importedSharedTexture.release(); throw graphicsFailure ?? new Error('avatar receiver retired') }
      receiver.accept(importedSharedTexture, message)
      ports.ipc.send(avatarChannels.accepted, { target: prepared.target, allocation: message.identity.allocation })
      return
    }
    if (!receiver) { importedSharedTexture.release(); return }
    receiver.receive(importedSharedTexture, message)
    if (prepared.version === 3 && positionAnchor !== undefined && isHidden() && !disposed && !retirement) {
      receiver.retireOverdue(positionAnchor.samplePosition)
    }
  })
  return {
    resize(width: number, height: number) {
      if (!layout || graphicsFailure) return
      const scale = Math.min(width / layout.width, height / layout.height)
      cover.resize(Math.round(layout.width * scale), Math.round(layout.height * scale))
    },
    async dispose() { if (disposed) return closeReceiver()
      ports.ipc.send(avatarChannels.disposed, { target: prepared?.target })
      disposed = true
      canvas.removeEventListener('webglcontextlost', onContextLost)
      canvas.removeEventListener('webglcontextrestored', onContextRestored)
      ports.ipc.removeListener(avatarChannels.position, position)
      ports.ipc.removeListener(avatarChannels.visibility, visibility)
      ports.ipc.removeListener(avatarChannels.prepare, prepare); ports.ipc.removeListener(avatarChannels.retire, retire)
      await closeReceiver(); cover.dispose()
    },
  }
}
