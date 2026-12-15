import { abortable, withChild } from '../abortable'
import { events, notifySubscriber } from '../events'
import { hooks } from '../hooks'
import type { DHInputMessage, DHOutputMessage } from '../types'
import type { AvatarStatus } from '../voice/avatarMediaHost'
import { createConversationBinding } from '../voice/conversationBinding'
import { createSnapshotObservation, type VoiceSessionSnapshot } from '../voice/sessionSnapshot'
import { createPlayerErrorBadge, voiceNoticeMessage } from './serviceUnavailableBadge'
import { avatarBridge } from '../voice/avatarBridge'
import { connectVoiceClient, VoiceProtocolError, type VoiceClientConnection } from './voiceConnections'
import type { DH2DSession, DH2DSessionConfig, DH2DSessionEvents } from './types'

/** Compatible conversation facade. Its QR container outlives presentation;
 * no video/RTC player is constructed and remount never owns the conversation. */
export function createDH2DSession(parent: HTMLElement, config?: DH2DSessionConfig): DH2DSession {
  const resolved = hooks.dh2d.defaultConfig(config)
  if (!resolved.voiceClient) throw new Error('voiceClient configuration is required; SDK RTC transport was removed')
  const logger = hooks.logger.push((_, ...args) => _('[dh2d]', ...args))
  const scope = abortable(), evt = events<DH2DSessionEvents>()
  const container = document.createElement('div'); container.id = 'mt_dh2d_container'
  container.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;z-index:2;pointer-events:none'; parent.appendChild(container)
  const binding = resolved.voiceClient.wechatPluginEndpoint
    ? createConversationBinding(resolved.voiceClient.wechatPluginEndpoint, container, logger) : undefined
  let closed = false, terminated = false, connection: VoiceClientConnection | undefined, retirement: Promise<void> | undefined
  let status: DH2DSession['status'] = 'pending', mediaStatus: AvatarStatus = 'loading'
  let latestVoiceStatus: DHOutputMessage | undefined
  const snapshots = createSnapshotObservation()
  const buffered: { message: DHInputMessage, resolve: () => void, reject: (error: Error) => void }[] = []
  const rejectBuffered = (error: Error) => {
    for (const entry of buffered.splice(0)) entry.reject(error)
  }
  let badge: HTMLElement | undefined
  let notice: string | undefined
  function refreshNotice(current?: VoiceClientConnection) {
    const state = current?.voice.serviceState()
    const snapshot = snapshots.value?.state
    const next = current ? voiceNoticeMessage(state?.status === 'unavailable' ? state.reason : undefined,
      current.voice.audioInputError(), Boolean(snapshot?.audio_input.wake_hint),
      snapshot?.asr_error === 'provider_failure', snapshot?.tts_error === 'provider_failure',
      mediaStatus === 'failed', state?.status === 'ready' ? snapshot?.network_warning : undefined) : undefined
    if (next === notice) return
    notice = next
    badge?.remove()
    badge = next ? createPlayerErrorBadge(container.ownerDocument, next) : undefined
    if (badge) container.append(badge)
  }
  let selectedId = resolved.sessionId
  const setStatus = (next: DH2DSession['status']) => { status = next; if (next !== 'connected') latestVoiceStatus = undefined; evt.emit('statuschange', next) }
  const setMedia = (next: AvatarStatus) => {
    if (mediaStatus === next) return
    mediaStatus = next
    refreshNotice(connection)
    evt.emit('mediaStatus', next)
  }
  const on: typeof evt.on = (event, handler) => {
    if (event === 'snapshot') return snapshots.subscribe(handler as (value: VoiceSessionSnapshot | undefined) => void)
    const off = evt.on(event, handler)
    if (event === 'mediaStatus') notifySubscriber(handler as (status: AvatarStatus) => void, mediaStatus)
    if (event === 'message' && status === 'connected' && latestVoiceStatus) notifySubscriber(handler as (value: DHOutputMessage) => void, { ...latestVoiceStatus })
    return off
  }
  const session: DH2DSession = {
    get sessionId() { return selectedId }, get videoId() { return resolved.videoId }, get status() { return status },
    get mediaStatus() { return mediaStatus },
    get snapshot() { return snapshots.value },
    get serviceNegotiated() { return status === 'connected' && !closed ? connection?.voice.serviceNegotiated() : undefined },
    get transportOpen() { return status === 'connected' && !closed && connection?.transportOpen === true },
    async resetAvatarPlayback() {
      if (closed || status !== 'connected' || !connection) return false
      const current = connection
      const result = await current.resetAvatarPlayback()
      return result && !closed && connection === current && status === 'connected'
    },
    observeAudioOutputLifecycle(edge) {
      if (closed || !connection) return
      connection.observeAudioOutputLifecycle(edge)
    },
    async send(message) {
      if (closed || terminated) throw new Error('Trying to send message after session is closed')
      if (message.type === 'config' || message.type === 'ping') return
      if (status === 'connected' && connection) return connection.send(message)
      return new Promise<void>((resolve, reject) => buffered.push({ message, resolve, reject }))
    },
    async config() { /* unchanged voice configuration has no wire equivalent */ },
    on, off<K extends keyof DH2DSessionEvents>(event: K, handler?: (value: DH2DSessionEvents[K]) => void) {
      if (event === 'snapshot') snapshots.unsubscribe(handler as ((value: VoiceSessionSnapshot | undefined) => void) | undefined)
      else if (handler) evt.off(event, handler)
      else evt.off(event)
    },
    attachMedia() { return connection?.attachMedia() ?? Promise.resolve() },
    detachMedia() { return connection?.detachMedia() ?? Promise.resolve() },
    mountAvatar(selector) { avatarBridge().mount(selector, resolved.videoId) },
    unmountAvatar() { avatarBridge().unmount() },
    close() {
      if (retirement) return retirement
      closed = true; scope.abort()
      const closing = connection?.close()
      if (closing) void closing.catch(() => {})
      retirement = (async () => {
        try { await Promise.race([completed, new Promise(resolve => setTimeout(resolve, 3000))]) }
        catch (error: any) { if (error.message !== 'connection aborted') { setStatus('failed'); throw error } }
      })()
      return retirement
    },
  }
  function observe(current: VoiceClientConnection) {
    const off = [current.onSnapshot(value => {
      if (closed || connection !== current) return
      snapshots.publish(value)
      if (!closed && connection === current) refreshNotice(current)
    }), current.on('serviceNegotiated', value => {
      if (!closed && status === 'connected' && connection === current) evt.emit('serviceNegotiated', value)
    }), current.on('mediaStatus', setMedia), current.on('audio', value => { if (value instanceof ArrayBuffer || (typeof Blob !== 'undefined' && value instanceof Blob)) evt.emit('audio', value) }), current.on('message', message => {
      if (message.type === 'session_ended') { void session.close().catch(() => {}); return }
      if (message.type === 'status_change') latestVoiceStatus = { ...message }
      refreshNotice(current)
      evt.emit('message', message)
    })]
    return () => off.forEach(unsubscribe => unsubscribe())
  }
  const completed = (async () => {
    try {
      await withChild(scope, child => hooks.dh2d.beforeConnectingSession(session, child))
      while (!closed) {
        let unobserve = () => {}
        const current = await withChild(scope, child => connectVoiceClient(logger, { container }, resolved, child, attempt => {
          connection = attempt
          const stop = observe(attempt)
          unobserve = stop
          return () => {
            stop()
            if (connection === attempt) {
              connection = undefined
              snapshots.publish(undefined)
              if (!closed) setMedia('loading')
              refreshNotice()
            }
          }
        }, binding))
        selectedId = current.sessionId
        try {
          if (closed) return
          setStatus('connected')
          if (current.voice.serviceNegotiated()) rejectBuffered(new Error('Voice text or control was not submitted before readiness.'))
          else for (const { message, resolve, reject } of buffered.splice(0)) void current.send(message).then(resolve, reject)
          await withChild(scope, child => untilFailed(current, resolved.reconnectInterval, child))
          // Ordinary reconnect must buffer controls before joining the retired
          // owner. Terminal protocol errors throw past this transition.
          if (!closed) { setStatus('reconnecting'); setMedia('loading') }
        } finally {
          unobserve()
          snapshots.publish(undefined)
          refreshNotice()
          await current.close()
          if (connection === current) connection = undefined
        }
      }
    } catch (error: any) {
      if (!closed) { setStatus('failed'); if (!(error instanceof VoiceProtocolError)) throw error }
    } finally {
      terminated = true
      rejectBuffered(new Error('Voice connection closed before submission.'))
      snapshots.publish(undefined)
      snapshots.unsubscribe()
      if (closed) setStatus('closed')
      try { await connection?.close() }
      finally { binding?.dispose(); container.remove(); await hooks.dh2d.afterClosingSession(session) }
    }
  })()
  void completed.catch(() => {})
  return session
}

/** Window/context-gated media failures have in-process recovery signals or a
 * gone renderer; all other post-handshake media failures (including PipeWire
 * output failures) reconnect cleanly through the existing session loop instead
 * of leaving the avatar permanently frozen. */
const PASSIVE_MEDIA_FAILURE_CAUSES = new Set(['webgl-context-lost', 'renderer-unavailable'])

/** Existing scheduled reconnect policy: idle at interval, otherwise next
 * sleeping/listening observation after the same interval. No media timer. */
async function untilFailed(connection: VoiceClientConnection, reconnectInterval: number, scope: ReturnType<typeof abortable>) {
  let status = 'sleeping', finish!: () => void
  const start = Date.now(), done = new Promise<void>(resolve => { finish = resolve })
  const unregister = scope.onabort(finish)
  const off = connection.on('message', message => {
    if (message.type !== 'status_change') return
    status = message.status
    if (reconnectInterval > 0 && ['sleeping', 'listening'].includes(status) && Date.now() - start > reconnectInterval) finish()
  })
  const offMedia = connection.on('mediaStatus', media => {
    if (media === 'failed' && !PASSIVE_MEDIA_FAILURE_CAUSES.has(connection.mediaFailureCause ?? '')) finish()
  })
  const timer = reconnectInterval > 0 ? setTimeout(() => { if (status === 'sleeping') finish() }, reconnectInterval) : undefined
  try { await Promise.race([done, connection.failure]) }
  catch (error) { if (error instanceof VoiceProtocolError) throw error }
  finally { if (timer !== undefined) clearTimeout(timer); offMedia(); off(); unregister() }
}
