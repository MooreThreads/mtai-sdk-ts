import type { TextureDiagnosticObserver } from './diagnostics'
import { notifySubscriber } from '../events'
import type { AvatarAttachment, AvatarMediaEvent, AvatarMediaHost } from '../voice/avatarMediaHost'
import type { AttachmentKey, Layout } from '../voice/localMediaProtocol'
import { AttachmentRuntime, type AvatarNative } from './attachmentRuntime'
import { prewarmTimelineWorker, type StandbyTimelineWorker } from './timelineWorkerHost'
import type { SharedTextures, TextureIdentity } from './mainTexture'
import { avatarChannels } from './preload'
const controlChannel = 'mtai:avatar:control'
const eventChannel = 'mtai:avatar:event'

type MainEvent = { sender: unknown, senderFrame: unknown }
export interface AvatarWindow {
  webContents: { readonly mainFrame: unknown, send(channel: string, payload: unknown): void,
    on(name: string, listener: (...args: any[]) => void): void, removeListener(name: string, listener: (...args: any[]) => void): void }
  on(name: string, listener: (...args: any[]) => void): void
  removeListener(name: string, listener: (...args: any[]) => void): void
  isDestroyed?(): boolean
  isMinimized?(): boolean
  isVisible?(): boolean
}
export interface MainPorts {
  ipcMain: { on(channel: string, listener: (event: MainEvent, payload: any) => void): void,
    removeListener(channel: string, listener: (event: MainEvent, payload: any) => void): void
    handle?(channel: string, listener: (event: MainEvent, payload: any) => Promise<void>): void
    removeHandler?(channel: string): void }
  app?: { on(name: string, listener: (...args: any[]) => void): void, removeListener(name: string, listener: (...args: any[]) => void): void }
  sharedTexture: SharedTextures
}
const same = (a?: AttachmentKey, b?: AttachmentKey) => !!a && !!b && a.sessionId === b.sessionId && a.generation === b.generation && a.attachment === b.attachment
function wait() { let resolve!: () => void, reject!: (error: Error) => void
  const promise = new Promise<void>((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }

/** One host for the existing main window. Renderer messages never choose the
 * socket path, native addon, FD, or arbitrary native operations. */
export function installAvatarHost(window: AvatarWindow, options: { socketPath: string, nativeAddonPath: string, diagnostics?: TextureDiagnosticObserver },
  ports: MainPorts = require('electron'), native: AvatarNative = require(options.nativeAddonPath)) : AvatarMediaHost {
  const listeners = new Set<(event: AvatarMediaEvent) => void>()
  let runtime: AttachmentRuntime | undefined, disposed = false, pendingTarget: AttachmentKey | undefined
  let prepared: ReturnType<typeof wait> | undefined, retired: ReturnType<typeof wait> | undefined
  const accepted = new Map<bigint, ReturnType<typeof wait>>()
  let unavailable = false, documentFailed = false, destinationDestroyed = false
  let navigatingDocument = false, bridgeChallenge: string | undefined, documentRevision = 0
  let documentReady = wait(); documentReady.resolve()
  let retirement: Promise<void> | undefined
  let revision = 0, pendingRevision: number | undefined, requestedGeneration: string | undefined
  let standbyWorker: StandbyTimelineWorker | undefined
  if (native.localMediaVersion === 3 && options.nativeAddonPath) {
    try { standbyWorker = prewarmTimelineWorker(options.nativeAddonPath) } catch { standbyWorker = undefined }
  }
  const emit = (event: AvatarMediaEvent) => {
    if (!destinationDestroyed) {
      try { window.webContents.send(eventChannel, event.type === 'failed' ? { ...event, error: undefined, message: event.error.message } : event) }
      catch (error) { console.error('SDK avatar event transport failed', error) }
    }
    for (const listener of [...listeners]) notifySubscriber(listener, event)
  }
  const trusted = (event: MainEvent) => event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame
  const onPrepared = (event: MainEvent, value: { target: AttachmentKey }) => { if (trusted(event) && same(value?.target, pendingTarget)) prepared?.resolve() }
  const onAccepted = (event: MainEvent, value: { target: AttachmentKey, allocation: bigint }) => { if (trusted(event) && same(value?.target, pendingTarget)) accepted.get(value.allocation)?.resolve() }
  const onRetired = (event: MainEvent, value: { target: AttachmentKey }) => { if (trusted(event) && same(value?.target, pendingTarget)) retired?.resolve() }
  const onSubmitted = (event: MainEvent, value: { identity: TextureIdentity, ok: boolean }) => {
    if (trusted(event) && same(value?.identity, pendingTarget)) runtime?.submitted(value.identity, value.ok)
  }
  const onUnseen = (event: MainEvent, value: { identity: TextureIdentity }) => {
    if (trusted(event) && same(value?.identity, pendingTarget)) runtime?.retiredUnseen(value.identity)
  }
  const onDisposed = (event: MainEvent) => { if (trusted(event)) gone() }
  const onFailed = (event: MainEvent, value: { target: AttachmentKey, message: string, retirementFailed?: boolean }) => {
    if (!trusted(event) || !same(value?.target, pendingTarget)) return
    const error = new Error(value.message)
    if (value.retirementFailed) retired?.reject(error)
    // Only a receiver cleanup error can reject the retirement barrier.
    else if (!retired && pendingRevision === revision) fail(error)
  }
  const onContextRestored = (event: MainEvent, value: { target: AttachmentKey }) => {
    // A failed runtime may already be retired. Its restore is still relevant
    // until an explicit detach, a new attach, or loss of this document.
    if (!disposed && !unavailable && pendingRevision === revision
        && trusted(event) && same(value?.target, pendingTarget)) {
      emit({ type: 'contextRestored', generation: value.target.generation })
    }
  }
  const fail = (error: Error) => {
    prepared?.reject(error); for (const pending of accepted.values()) pending.reject(error)
    try { if (runtime) emit({ type: 'failed', generation: runtime.attachment.generation, error }) }
    finally { void closeCurrent().catch(() => {}) }
  }
  const closeCurrent = () => {
    if (retirement) return retirement
    const owned = runtime
    if (!owned) return Promise.resolve()
    const attempt = owned.close(); retirement = attempt
    void attempt.then(() => { if (runtime === owned) runtime = undefined; retirement = undefined }, () => { retirement = undefined })
    return attempt
  }
  const gone = () => { pendingRevision = undefined; documentFailed = true; unavailable = true; documentReady.reject(new Error('avatar renderer unavailable')); retired?.resolve(); fail(new Error('avatar renderer retired')) }
  const readWindowHidden = (fallback: boolean) => {
    if (destinationDestroyed || window.isDestroyed?.()) return true
    const minimized = typeof window.isMinimized === 'function' ? window.isMinimized() : undefined
    const visible = typeof window.isVisible === 'function' ? window.isVisible() : undefined
    if (minimized !== undefined || visible !== undefined) return Boolean(minimized) || visible === false
    return fallback
  }
  let windowHidden = readWindowHidden(false)
  const sendWindowVisibility = () => {
    if (disposed || destinationDestroyed || unavailable || navigatingDocument || documentFailed || window.isDestroyed?.()) return
    try { window.webContents.send(avatarChannels.visibility, { hidden: windowHidden }) }
    catch (error) { console.error('SDK avatar visibility transport failed', error) }
  }
  const syncWindowVisibility = (fallback: boolean) => {
    const nextHidden = readWindowHidden(fallback)
    if (nextHidden === windowHidden) return
    windowHidden = nextHidden
    sendWindowVisibility()
  }
  const onWindowHidden = () => syncWindowVisibility(true)
  const onWindowShown = () => syncWindowVisibility(false)
  const windowVisibilityEvents = [
    ['minimize', onWindowHidden],
    ['hide', onWindowHidden],
    ['restore', onWindowShown],
    ['show', onWindowShown],
    ['maximize', onWindowShown],
    ['focus', onWindowShown],
    ['enter-full-screen', onWindowShown],
  ] as const
  const bridgeReady = (event: MainEvent, token?: string) => {
    if (!trusted(event) || documentFailed || navigatingDocument || destinationDestroyed) return
    if (bridgeChallenge !== undefined && token !== bridgeChallenge) return
    unavailable = false; documentReady.resolve()
    windowHidden = readWindowHidden(windowHidden)
    sendWindowVisibility()
  }
  const committed = () => {
    navigatingDocument = false
    bridgeChallenge = `document-${++documentRevision}`
    if (!documentFailed) window.webContents.send(avatarChannels.bridgeChallenge, bridgeChallenge)
  }
  const navigating = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => {
    if (mainFrame && !inPlace) {
      gone()
      // A new document may install a fresh bridge. Keep it unavailable while
      // loading; any preload failure for this document must survive load end.
      navigatingDocument = true; bridgeChallenge = undefined
      documentFailed = false
      documentReady = wait(); void documentReady.promise.catch(() => {})
    }
  }
  const gpuGone = (_event: unknown, details: { type: string }) => {
    // Chromium can restart the GPU process while the document still owns its
    // receiver. Join the normal retirement and let that canvas report restoration.
    if (details.type === 'GPU' && runtime && !retirement && pendingRevision === revision) {
      fail(new Error('avatar WebGL context lost'))
    }
  }
  const destroyed = () => {
    destinationDestroyed = true
    try { gone() } finally { void dispose().catch(() => {}) }
  }
  const handlers = [[avatarChannels.bridgeReady, bridgeReady], [avatarChannels.prepared, onPrepared], [avatarChannels.accepted, onAccepted], [avatarChannels.retired, onRetired],
    [avatarChannels.unseen, onUnseen], [avatarChannels.disposed, onDisposed], [avatarChannels.submitted, onSubmitted], [avatarChannels.failed, onFailed],
    [avatarChannels.contextRestored, onContextRestored]] as const
  for (const [channel, handler] of handlers) ports.ipcMain.on(channel, handler)
  window.webContents.on('did-start-navigation', navigating); window.webContents.on('dom-ready', committed)
  window.webContents.on('render-process-gone', gone); window.webContents.on('preload-error', gone)
  window.on('closed', destroyed); ports.app?.on('child-process-gone', gpuGone)
  for (const [event, handler] of windowVisibilityEvents) window.on(event, handler)
  const control = async (event: MainEvent, value: { operation: string, target?: AvatarAttachment, request?: Parameters<AvatarMediaHost['stop']>[0] }) => {
    if (!trusted(event)) throw new Error('avatar control sender rejected')
    if (value?.operation === 'attach' && value.target && typeof value.target.conversationSessionId === 'string'
      && typeof value.target.dh2dSessionId === 'string' && typeof value.target.generation === 'string' && typeof value.target.attachment === 'string') {
      await host.attach(value.target); return
    }
    if (value?.operation === 'stop' && value.request && typeof value.request.generation === 'string'
      && ['interrupt', 'clear', 'detach'].includes(value.request.reason)
      && (value.request.turnId === undefined || typeof value.request.turnId === 'string')) {
      await host.stop(value.request); return
    }
    throw new Error('invalid avatar control')
  }
  ports.ipcMain.handle?.(controlChannel, control)
  async function dispose() {
    disposed = true; ++revision
    await Promise.allSettled([closeCurrent(), standbyWorker?.dispose()])
    standbyWorker = undefined
    ports.ipcMain.removeHandler?.(controlChannel)
    for (const [channel, handler] of handlers) ports.ipcMain.removeListener(channel, handler)
    window.webContents.removeListener('did-start-navigation', navigating); window.webContents.removeListener('dom-ready', committed)
    window.webContents.removeListener('render-process-gone', gone); window.webContents.removeListener('preload-error', gone)
    window.removeListener('closed', destroyed); ports.app?.removeListener('child-process-gone', gpuGone); listeners.clear()
    for (const [event, handler] of windowVisibilityEvents) window.removeListener(event, handler)
  }
  const host: AvatarMediaHost = {
    async attach(attachment: AvatarAttachment) {
      if (disposed) throw new Error('avatar host disposed')
      const operation = ++revision
      requestedGeneration = attachment.generation
      await closeCurrent()
      if (disposed || operation !== revision) throw new Error('avatar attachment superseded')
      prepared = retired = undefined; accepted.clear()
      pendingTarget = { sessionId: attachment.dh2dSessionId, generation: attachment.generation, attachment: attachment.attachment }
      pendingRevision = operation
      const destination = {
        get frame() { return window.webContents.mainFrame },
        async prepare(target: AttachmentKey, layouts: readonly [Layout, Layout], version: 2 | 3 = 2) {
          if (documentFailed) throw new Error('avatar renderer unavailable')
          prepared = wait()
          await Promise.race([documentReady.promise, prepared.promise])
          if (unavailable) throw new Error('avatar renderer unavailable')
          windowHidden = readWindowHidden(windowHidden)
          sendWindowVisibility()
          window.webContents.send(avatarChannels.prepare, { target, layouts, version }); return prepared.promise
        },
        outputPosition(target: AttachmentKey, samplePosition: bigint, valid: boolean, observedNs?: bigint) {
          window.webContents.send(avatarChannels.position,
            observedNs !== undefined ? { target, samplePosition, observedNs, valid } : { target, samplePosition, valid })
        },
        accepted(_target: AttachmentKey, allocation: bigint) {
          const pending = wait(); accepted.set(allocation, pending); return pending.promise
        },
        retire(target: AttachmentKey) {
          prepared?.reject(new Error('avatar preparation retired'))
          for (const pending of accepted.values()) pending.reject(new Error('avatar preparation retired'))
          if (unavailable || !prepared) return Promise.resolve()
          retired = wait(); window.webContents.send(avatarChannels.retire, target); return retired.promise
        },
      }
      runtime = new AttachmentRuntime(attachment, options.socketPath, native, ports.sharedTexture, destination, emit, options.diagnostics, options.nativeAddonPath,
        () => { void closeCurrent().catch(error => emit({ type: 'failed', generation: attachment.generation, error })) },
        () => standbyWorker?.claim())
      return runtime.attach()
    },
    async stop(request) {
      if (request.reason === 'detach' && request.generation === requestedGeneration) { ++revision; await closeCurrent(); return }
      if (!runtime || request.generation !== runtime.attachment.generation) return
      await runtime.stop(request.turnId)
    },
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    dispose,
  }
  return host
}
