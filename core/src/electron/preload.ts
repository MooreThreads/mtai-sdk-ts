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
  // The application subscribes here. This is later than main's applied decision
  // and can be observed even when the app supplies no main-process observer.
  const traceApplied = process.env.MTAI_TEXTURE_TRACE === '1'
  let traceTarget: AttachmentKey | undefined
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
      if (traceApplied) traceTarget = { sessionId: target.dh2dSessionId, generation, attachment: target.attachment }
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
      if (!receiver) receiver = installAvatarBridge(element)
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
    if (traceTarget && value.type === 'pictureApplied') {
      try {
        const performanceMs = performance.now()
        const monotonicNs = process.hrtime?.bigint?.().toString()
        console.timeStamp('mtai.texture ' + JSON.stringify({
          stage: 'picture.callback', identity: { ...traceTarget, sequence: value.sequence.toString() },
          performanceMs, timeOriginMs: performance.timeOrigin, detail: { monotonicNs },
        }))
      } catch { /* Tracing cannot suppress an application event. */ }
    }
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
  // If a visible refresh had no eligible picture, a late arrival can use
  // that unused draw. Future samples still wait for the audio clock.
  let unusedRefresh = false
  let windowHidden = false
  const isHidden = () => (typeof document !== 'undefined' && document.hidden === true) || windowHidden
  // A wakeup only offers an unused visible draw. The latest audio anchor
  // always decides eligibility, including when a callback runs late.
  let sampleWake: ReturnType<typeof setTimeout> | undefined
  let sampleWakeToken = 0
  let scheduledWake: { owner: TextureReceiver, next: bigint, due: bigint } | undefined
  const subMsChannel = !input?.monotonicNs && typeof MessageChannel === 'function' ? new MessageChannel() : undefined
  let subMsCallback: (() => void) | undefined
  if (subMsChannel) {
    subMsChannel.port1.onmessage = () => {
      const fn = subMsCallback
      subMsCallback = undefined
      fn?.()
    }
  }
  function cancelSampleWake() {
    sampleWakeToken++
    if (sampleWake !== undefined) clearTimeout(sampleWake)
    sampleWake = undefined
    subMsCallback = undefined
    scheduledWake = undefined
  }
  function scheduleSampleWake() {
    if (disposed || retirement || contextLost || isHidden() || !unusedRefresh ||
        !receiver || !monotonicNs || prepared?.version !== 3) return cancelSampleWake()
    const anchor = positionAnchor
    const next = receiver.nextPosition()
    const rate = prepared.layouts[0].sampleRate
    if (!anchor?.observedNs || anchor.samplePosition <= 0n || next === undefined ||
        next <= anchor.samplePosition || !Number.isSafeInteger(rate) || rate <= 0) return cancelSampleWake()
    const hz = BigInt(rate)
    const due = anchor.observedNs + ((next - anchor.samplePosition) * NS_PER_SECOND + hz - 1n) / hz
    const now = monotonicNs()
    const remaining = due - now
    // Position feedback may run ahead of an already due timer callback.
    // Leave that wake queued. It rechecks the current receiver, target and
    // audio anchor before drawing, even if this update moved the clock.
    if (remaining <= 0n) return
    if (scheduledWake && scheduledWake.owner === receiver && scheduledWake.next === next && scheduledWake.due === due) return
    cancelSampleWake()
    const owner = receiver
    const token = sampleWakeToken
    scheduledWake = { owner, next, due }
    const arm = (prevNow: bigint, allowSubMs: boolean) => {
      if (sampleWakeToken !== token) return
      if (disposed || retirement || contextLost || isHidden() || !unusedRefresh ||
          receiver !== owner || !positionAnchor || owner.nextPosition() !== next) { scheduledWake = undefined; return }
      const curAnchor = positionAnchor
      if (!curAnchor.observedNs || curAnchor.samplePosition <= 0n) { scheduledWake = undefined; return }
      const curDue = curAnchor.observedNs + ((next - curAnchor.samplePosition) * NS_PER_SECOND + hz - 1n) / hz
      const curNow = monotonicNs()
      const left = curDue - curNow
      if (left <= 0n) {
        scheduledWake = undefined
        const played = extrapolateSamplePosition(curAnchor, rate, monotonicNs)
        if (played >= next && owner.refresh(played, curAnchor, monotonicNs, 'sample')) {
          unusedRefresh = false
        }
        return
      }
      // On the real monotonic clock, wake ~3ms early via coarse setTimeout,
      // refine with 1ms setTimeout, and finish the final <=1.2ms via
      // non-blocking MessageChannel hops for sub-ms 40.00ms cadence.
      if (subMsChannel && allowSubMs && left <= 1_200_000n) {
        subMsCallback = () => arm(curNow, true)
        subMsChannel.port2.postMessage(null)
        return
      }
      const delayMs = subMsChannel
        ? (left > 4_500_000n
          ? Math.max(1, Number((left - 4_000_000n) / 1_000_000n))
          : (left > 1_200_000n ? 1 : Number((left + 999_999n) / 1_000_000n)))
        : Number((left + 999_999n) / 1_000_000n)
      const wake = setTimeout(() => {
        if (sampleWake !== wake || sampleWakeToken !== token) return
        sampleWake = undefined
        if (disposed || retirement || contextLost || isHidden() || !unusedRefresh ||
            receiver !== owner || !positionAnchor || owner.nextPosition() !== next) { scheduledWake = undefined; return }
        const afterNow = monotonicNs()
        const latestAnchor = positionAnchor
        const played = extrapolateSamplePosition(latestAnchor, rate, monotonicNs)
        if (played >= next) {
          scheduledWake = undefined
          if (owner.refresh(played, latestAnchor, monotonicNs, 'sample')) {
            unusedRefresh = false
          }
          return
        }
        if (subMsChannel && afterNow > curNow) {
          arm(curNow, true)
        } else {
          scheduledWake = undefined
        }
      }, delayMs)
      sampleWake = wake
    }
    arm(now, Boolean(subMsChannel))
  }
  const visibility = (_event: unknown, value: { hidden?: boolean }) => {
    cancelSampleWake()
    windowHidden = value?.hidden === true
    unusedRefresh = false
    if (windowHidden && prepared?.version === 3 && positionAnchor !== undefined && receiver && !disposed && !retirement) {
      receiver.retireOverdue(positionAnchor.samplePosition)
    }
  }
  const refresh = () => {
    refreshId = undefined
    if (!receiver || disposed || retirement) return
    if (positionAnchor !== undefined) {
      const drew = receiver.refresh(extrapolateSamplePosition(positionAnchor, prepared?.layouts[0].sampleRate, monotonicNs),
        positionAnchor, monotonicNs)
      unusedRefresh = !drew && !isHidden()
      scheduleSampleWake()
    }
    refreshId = requestAnimationFrame(refresh)
  }
  const position = (_event: unknown, value: { target: AttachmentKey, samplePosition: bigint, valid: boolean, observedNs?: bigint }) => {
    if (disposed || retirement || prepared?.version !== 3 || !same(value.target, prepared.target)) return
    if (!value.valid) {
      cancelSampleWake()
      positionAnchor = undefined
      unusedRefresh = false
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
      unusedRefresh = false
      receiver.retireOverdue(positionAnchor.samplePosition)
    } else if (receiver && unusedRefresh && !contextLost && positionAnchor.observedNs !== undefined) {
      // A previously queued picture can become due on confirmed playout
      // progress before the next animation callback. Do not project forward.
      if (receiver.refresh(positionAnchor.samplePosition, positionAnchor, monotonicNs, 'position')) {
        unusedRefresh = false
      }
    }
    scheduleSampleWake()
  }
  let graphicsTarget: AttachmentKey | undefined
  let contextLost = false
  let retirement: Promise<void> | undefined
  const onContextLost = (event: Event) => {
    event.preventDefault()
    cancelSampleWake()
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
    unusedRefresh = false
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
    cancelSampleWake()
    if (refreshId !== undefined) cancelAnimationFrame(refreshId)
    refreshId = undefined; positionAnchor = undefined; unusedRefresh = false
    const owned = receiver
    let closing: Promise<void>
    try { closing = owned?.close() ?? Promise.resolve() }
    catch (error) { closing = Promise.reject(error) }
    retirement = closing.then(() => {
      if (receiver === owned) { receiver = undefined; prepared = undefined }
    })
    return retirement
  }
  const teardown = (notifyMain: boolean) => {
    if (disposed) return closeReceiver()
    if (notifyMain) ports.ipc.send(avatarChannels.disposed, { target: prepared?.target })
    disposed = true
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pagehide', onPageHide)
    }
    canvas.removeEventListener('webglcontextlost', onContextLost)
    canvas.removeEventListener('webglcontextrestored', onContextRestored)
    ports.ipc.removeListener(avatarChannels.position, position)
    ports.ipc.removeListener(avatarChannels.visibility, visibility)
    ports.ipc.removeListener(avatarChannels.prepare, prepare); ports.ipc.removeListener(avatarChannels.retire, retire)
    subMsChannel?.port1.close(); subMsChannel?.port2.close()
    return closeReceiver().then(() => { cover.dispose() })
  }
  const onPageHide = () => { void teardown(false).catch(() => {}) }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', onPageHide)
  }
  const retire = (_event: unknown, target: AttachmentKey) => {
    if (!prepared || !same(target, prepared.target)) { ports.ipc.send(avatarChannels.retired, { target }); return }
    void closeReceiver().then(() => ports.ipc.send(avatarChannels.retired, { target })).catch(error => fail(error, true))
  }
  ports.ipc.on(avatarChannels.position, position)
  ports.ipc.on(avatarChannels.visibility, visibility)
  ports.ipc.on(avatarChannels.prepare, prepare); ports.ipc.on(avatarChannels.retire, retire)
  ports.sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture }, message) => {
    if (diagnostics && message.identity.sequence !== 0n) {
      textureDiagnostic(diagnostics, 'receiver.entry', message.identity,
        typeof message.samplePosition === 'bigint' ? { samplePosition: message.samplePosition.toString() } : {}, monotonicNs)
    }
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
    receiver.receive(importedSharedTexture, message, false, !isHidden() && !contextLost)
    if (prepared.version === 3 && positionAnchor !== undefined && !disposed && !retirement) {
      if (isHidden()) {
        unusedRefresh = false
        receiver.retireOverdue(positionAnchor.samplePosition)
      } else if (!contextLost && unusedRefresh && typeof message.samplePosition === 'bigint') {
        const sample = extrapolateSamplePosition(positionAnchor, prepared.layouts[0].sampleRate, monotonicNs)
        if (message.samplePosition <= sample && receiver.refresh(sample, positionAnchor, monotonicNs, 'arrival')) {
          unusedRefresh = false
        }
      }
    }
    scheduleSampleWake()
  })
  return {
    resize(width: number, height: number) {
      if (!layout || graphicsFailure) return
      const scale = Math.min(width / layout.width, height / layout.height)
      cover.resize(Math.round(layout.width * scale), Math.round(layout.height * scale))
    },
    dispose() { return teardown(true) },
  }
}
