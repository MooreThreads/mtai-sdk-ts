import { events, notifySubscriber } from '../events'
import type { DHInputMessage, DHOutputMessage, Logger } from '../types'
import type { AudioOutputLifecycleEdge, DH2DVoiceClientConfig } from '../dh2d/types'
import { createVoiceMessageAdapter, PROTOCOL_VERSION } from './adapter'
import { createVoiceInputControl } from './inputControl'
import { createVoiceMicrophone, type VoiceMicrophone } from './microphone'
import { createConversationBinding, type ConversationBinding } from './conversationBinding'
import { createSnapshotObservation } from './sessionSnapshot'
import { createTurnTransitionTracker } from './turnTransition'
import { VoiceProtocolError, voiceClientWebSocketUrl, sendVoiceClientMessage,
  isFrontendToolCall, isSerializedFrontendToolResult, sanitizeFrontendToolResult, FRONTEND_TOOL_FAILURE } from './conversationProtocol'
import type { AvatarAttachment, AvatarMediaEvent, AvatarMediaHost, AvatarStatus } from './avatarMediaHost'

/** Deadline for the voice client to acknowledge a negotiated `text.input`. */
export const TEXT_INPUT_ACK_TIMEOUT_MS = 10_000

export type ConversationEvents = {
  message: DHOutputMessage,
  /** Notification only; paired avatar audio belongs exclusively to mediaHost. */
  audio: unknown,
  mediaStatus: AvatarStatus,
  serviceNegotiated: boolean,
}

function commandFailed(message: { type: string, [key: string]: any }): boolean {
  if (message.type === 'error' || message.ok === false || message.error) return true
  const status = message.status ?? message.result
  if (typeof status === 'string') return /^(failed|failure|error|refused|rejected|denied)$/i.test(status)
  return status?.ok === false || Boolean(status?.error)
}

/** Internal SDK seam. Public session/React integration supplies these owners;
 * applications do not construct native adapters or per-frame callbacks.
 */
export type ConversationOptions = {
  voice: DH2DVoiceClientConfig & { sessionId: string },
  videoId: string,
  mediaHost: AvatarMediaHost,
  logger: Logger,
  audioInput?: boolean | MediaStream,
  bindingContainer?: HTMLElement,
  binding?: ConversationBinding,
  socketFactory?: (url: string) => WebSocket,
  attachmentIdFactory?: () => string,
  microphoneFactory?: (onPcm: (data: Uint8Array) => void, onLost: () => void) => VoiceMicrophone,
}

/** Owns one voice-WebSocket attempt, independently of media presentation.
 * The session coordinator owns connection timeouts and retries. Local media
 * recovery stays with this attempt and preserves conversation-owned QR/tools.
 */
export function createConversationConnection(options: ConversationOptions) {
  const sessionId = options.voice.sessionId
  const url = new URL(voiceClientWebSocketUrl(options.voice.interaction_endpoint, options.videoId, sessionId))
  url.searchParams.set('service_snapshot', 'v1')
  url.searchParams.set('network_notice', 'v1')
  const ws = (options.socketFactory ?? (address => new WebSocket(address)))(url.toString())
  const snapshots = createSnapshotObservation()
  let acknowledgedEpoch: string | undefined
  let acknowledgedGeneration = -1
  const outputGeneration = new Map<string, number>()
  const pendingSubmissions = new Map<string, {
    reply: 'text.accepted' | 'command.result',
    resolve: () => void,
    reject: (error: Error) => void,
    timer?: ReturnType<typeof setTimeout>,
  }>()
  const clearPendingSubmission = (requestId: string) => {
    const pending = pendingSubmissions.get(requestId)
    if (pending?.timer !== undefined) clearTimeout(pending.timer)
    pendingSubmissions.delete(requestId)
  }
  const rejectPendingSubmissions = (error: Error) => {
    for (const pending of pendingSubmissions.values()) {
      if (pending.timer !== undefined) clearTimeout(pending.timer)
      pending.reject(error)
    }
    pendingSubmissions.clear()
  }
  const evt = events<ConversationEvents>()
  let disposed = false, protocolConfirmed = false, startSent = false
  let canonical: string | undefined
  let localMediaVersion: 2 | 3 = 2
  let target: AvatarAttachment | undefined
  let mediaHealthy = false, mediaStatus: AvatarStatus = 'loading'
  let lastMediaFailureCause: string | undefined
  let mediaStatusRevision = 0
  let mediaStatusListeners: ((status: AvatarStatus) => void)[] = []
  let lastSequence = 0n
  let retirement: Promise<void> | undefined
  let mediaTransition: Promise<void> = Promise.resolve()
  let mediaRevision = 0
  let recoveryRevision = 0
  let attachedRecoveryRevision = 0
  let recoveryScheduledFor: AvatarAttachment | undefined
  let outputLost = false
  let pendingOutputReset = false
  const stops = new Set<Promise<void>>()
  const outbound: (string | Uint8Array)[] = []
  const accepted = new Set<string>(), reported = new Set<string>()
  const tracker = createTurnTransitionTracker()
  let resolveReady!: () => void, rejectReady!: (error: Error) => void, rejectFailure!: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  const failure = new Promise<never>((_, reject) => { rejectFailure = reject })
  void ready.catch(() => {})
  void failure.catch(() => {})
  function sendFrame(data: string | Uint8Array) {
    if (disposed) return
    if (ws.readyState !== 1 || !protocolConfirmed) outbound.push(data)
    else {
      if (adapter.serviceNegotiated() && adapter.serviceState()?.status !== 'ready') {
        const type = typeof data === 'string' ? JSON.parse(data).type : undefined
        if (!['audio.input.released', 'capture.ended', 'playback.ended'].includes(type)) return
      }
      ws.send(data)
    }
  }
  const adapter = createVoiceMessageAdapter({ sessionId, onClientSend: frame => sendFrame(JSON.stringify(frame)) })
  const input = createVoiceInputControl({ sessionId,
    onPrepared: () => observeRecoverySignal(true),
    send: frame => sendFrame(frame instanceof Uint8Array ? frame : JSON.stringify(frame)),
    create: (onPcm, onLost) => {
    if (options.microphoneFactory) return options.microphoneFactory(onPcm, onLost)
    if (options.audioInput !== true) throw new Error('host-default microphone input unavailable or overridden')
    return createVoiceMicrophone({ audioInput: true, logger: options.logger, onPcm, onLost })
  } })
  const ownedBinding = !options.binding && options.voice.wechatPluginEndpoint
    ? createConversationBinding(options.voice.wechatPluginEndpoint, options.bindingContainer, options.logger) : undefined
  const toolHandler = options.voice.frontendToolHandler ?? options.binding?.handler ?? ownedBinding?.handler

  function setMediaStatus(status: AvatarStatus) {
    if (status !== 'failed') lastMediaFailureCause = undefined
    if (disposed || mediaStatus === status) return
    mediaStatus = status
    const revision = ++mediaStatusRevision
    // Listener storage is immutable during dispatch. A reentrant detach can
    // emit loading, or close can retire the connection, before the next call.
    const listeners = mediaStatusListeners
    for (const listener of listeners) {
      if (disposed || revision !== mediaStatusRevision) break
      notifySubscriber(listener, status)
    }
  }
  function offMediaStatus(handler?: (status: AvatarStatus) => void) {
    mediaStatusListeners = handler ? mediaStatusListeners.filter(listener => listener !== handler) : []
  }
  function markMediaReady() {
    if (mediaStatus !== 'ready') attachedRecoveryRevision = recoveryRevision
    setMediaStatus('ready')
  }
  function mediaFailureCause(error?: unknown, sequence?: bigint): string {
    if (sequence !== undefined) return 'sequence-gap'
    const message = error instanceof Error ? error.message : ''
    return message.startsWith('PipeWire ') || message.includes('PipeWire') ? 'pipewire-output'
      : message === 'avatar WebGL context lost' ? 'webgl-context-lost'
      : message.startsWith('connect local media:') ? 'local-media-connect'
      : message === 'avatar renderer unavailable' || message === 'avatar renderer retired' ? 'renderer-unavailable'
      : message.startsWith('producer detached:') || message === 'producer disconnected before EOS' ? 'producer-disconnected'
      : message.includes('transfer shared texture timed out') ? 'shared-texture-transfer'
      : error instanceof Error ? 'error' : 'unknown'
  }
  function logMediaFailure(generation: string, origin: 'host-event' | 'attach' | 'sequence-gap' | 'stop',
    error?: unknown, sequence?: bigint) {
    try {
      const cause = mediaFailureCause(error, sequence)
      const detail = sequence === undefined ? { cause }
        : { expectedSequence: (lastSequence + 1n).toString(), observedSequence: sequence.toString() }
      options.logger.error('Avatar media failure', { generation, origin, ...detail })
    } catch { /* diagnostic sinks cannot interrupt media state changes */ }
  }
  function mediaFailed(generation: string, origin: 'host-event' | 'attach' | 'sequence-gap' | 'stop',
    error?: unknown, sequence?: bigint) {
    if (disposed || target?.generation !== generation || !mediaHealthy) return
    const revision = mediaRevision
    mediaHealthy = false
    lastMediaFailureCause = mediaFailureCause(error, sequence)
    logMediaFailure(generation, origin, error, sequence)
    if (disposed || target?.generation !== generation) return
    setMediaStatus('failed')
    if (revision === mediaRevision) recoverFailedMedia()
  }
  function observeRecoverySignal(onlyWhenFailed = false) {
    if (disposed) return
    if (onlyWhenFailed && mediaStatus !== 'failed') return
    ++recoveryRevision
    recoverFailedMedia()
  }
  const observeDeviceChange = () => observeRecoverySignal()
  function observeAudioOutputLifecycle(edge: AudioOutputLifecycleEdge) {
    if (disposed) return
    if (edge === 'lost') {
      pendingOutputReset = false
      outputLost = protocolConfirmed
      return
    }
    const wasLost = outputLost
    outputLost = false
    ++recoveryRevision
    if (mediaStatus === 'failed') {
      recoverFailedMedia()
      return
    }
    if (edge === 'ready' && wasLost && protocolConfirmed) {
      if (playbackReset) pendingOutputReset = true
      else void resetAvatarPlayback().catch(() => {})
    }
  }
  function recoverFailedMedia() {
    if (disposed || !target || mediaStatus !== 'failed'
        || recoveryRevision <= attachedRecoveryRevision
        || recoveryScheduledFor === target) return
    // Serialize replacement through attachMedia so retirement joins before
    // the next attachment opens. Newer signals arriving during retirement or
    // attach keep advancing recoveryRevision rather than being dropped.
    recoveryScheduledFor = target
    void attachMedia()
  }
  function stopMedia(request: Parameters<AvatarMediaHost['stop']>[0]) {
    // A native adapter can fail synchronously as well as reject asynchronously.
    // Both remain owned cleanup work, independent of baseline receipt timing.
    let operation: Promise<void>
    try { operation = options.mediaHost.stop(request) }
    catch (error) { operation = Promise.reject(error) }
    stops.add(operation)
    void operation.then(() => stops.delete(operation), error => {
      // A rejected retirement remains owned until close can report it.
      if (request.reason === 'detach') logMediaFailure(request.generation, 'stop', error)
      else mediaFailed(request.generation, 'stop', error)
    })
    return operation
  }
  function acknowledge(turnId: string, applied = false) {
    if (disposed || reported.has(turnId) || (adapter.serviceNegotiated() && !accepted.has(turnId))) return
    reported.add(turnId)
    accepted.delete(turnId)
    const frame = adapter.playbackEnded(turnId)
    sendFrame(JSON.stringify(applied && adapter.serviceNegotiated() ? { ...frame, disposition: 'played' } : frame))
  }
  function observeMedia(event: AvatarMediaEvent) {
    if (disposed || event.generation !== target?.generation) return
    if (event.type === 'failed') { mediaFailed(event.generation, 'host-event', event.error); return }
    if (event.type === 'contextRestored') {
      try { options.logger.log('Avatar WebGL context restored', { generation: event.generation }) }
      catch { /* diagnostic sinks cannot interrupt recovery */ }
      if (target?.generation === event.generation) observeRecoverySignal()
      return
    }
    if (!mediaHealthy) return
    if (event.type === 'pictureApplied') { markMediaReady(); return }
    if (event.sequence <= lastSequence) return
    if (event.sequence !== lastSequence + 1n) { mediaFailed(event.generation, 'sequence-gap', undefined, event.sequence); return }
    lastSequence = event.sequence
    // Commit the already-applied observation before readiness subscribers can
    // detach/remount the view; they cannot retroactively unplay a valid A→B.
    const { endedTurnId, observedTurnId } = tracker.observe(event.turnId ? [event.turnId] : [])
    if (endedTurnId !== undefined) acknowledge(endedTurnId, true)
    if (!disposed && observedTurnId !== undefined) adapter.observeAvatarTurn(observedTurnId)
    if (disposed || target?.generation !== event.generation || !mediaHealthy) return
    markMediaReady()
  }
  const unsubscribeMedia = options.mediaHost.subscribe(observeMedia)
  const mediaDevices = globalThis.navigator?.mediaDevices
  mediaDevices?.addEventListener('devicechange', observeDeviceChange)

  function attachMedia(): Promise<void> {
    const revision = ++mediaRevision
    const superseded = mediaTransition
    const failedOld = target && !mediaHealthy ? target : undefined
    let cancelFailed: Promise<void> | undefined
    if (failedOld) {
      target = undefined // fence callbacks before asynchronous retirement
      cancelFailed = stopMedia({ generation: failedOld.generation, reason: 'detach' })
      void cancelFailed.catch(() => {})
    }
    const barrier = cancelFailed
      ? Promise.allSettled([cancelFailed, superseded]).then(results => {
        const rejected = results.find(result => result.status === 'rejected')
        if (rejected?.status === 'rejected') throw rejected.reason
      })
      : superseded
    const operation = barrier.then(async () => {
      if (disposed || revision !== mediaRevision || canonical === undefined) return
      if (!target || !mediaHealthy) {
        if (target) {
          const old = target
          target = undefined // fence callbacks before asynchronous retirement
          await stopMedia({ generation: old.generation, reason: 'detach' })
        }
        if (disposed || revision !== mediaRevision) return
        // Notify before installing a provisional target: a reentrant attach
        // must never reuse an owner which has not reached the host.
        setMediaStatus('loading')
        if (disposed || revision !== mediaRevision) return
        const identity = (options.attachmentIdFactory ?? (() => crypto.randomUUID()))()
        const next: AvatarAttachment = { conversationSessionId: sessionId, dh2dSessionId: canonical, avatarId: options.videoId,
          generation: identity, attachment: identity, localMediaVersion }
        target = next
        recoveryScheduledFor = undefined
        attachedRecoveryRevision = recoveryRevision
        lastSequence = 0n
        // Acceptance can emit sequence 1 before the await continuation.
        // The captured target already fences that healthy observation.
        mediaHealthy = true
        try {
          await options.mediaHost.attach(next)
        } catch (error) {
          mediaFailed(next.generation, 'attach', error)
          return
        }
        if (target !== next || !mediaHealthy) return
      }
      if (disposed || revision !== mediaRevision) return
      if (!startSent) {
        const start = adapter.startFrame()
        ws.send(JSON.stringify(localMediaVersion === 3 ? { ...start, playback_attachment: target.attachment } : start))
        startSent = true
      }
    })
    // Observe rejection without replacing it with a successful barrier: a
    // failed native retirement must not admit a replacement audio owner.
    mediaTransition = operation
    void operation.catch(() => {})
    return operation
  }

  function detachMedia(): Promise<void> {
    ++mediaRevision // invalidate even an attach queued before installing target
    const superseded = mediaTransition
    const old = target
    target = undefined
    mediaHealthy = false
    let finishStop!: () => void, failStop!: (reason: unknown) => void
    const stop = new Promise<void>((resolve, reject) => { finishStop = resolve; failStop = reject })
    const operation = Promise.allSettled([stop, superseded]).then(results => {
      const rejected = results.find(result => result.status === 'rejected')
      if (rejected?.status === 'rejected') throw rejected.reason
    })
    // Publish first: both a native callback and a loading subscriber can
    // synchronously request replacement. Neither may bypass this retirement.
    mediaTransition = operation
    void operation.catch(() => {})
    if (old) void stopMedia({ generation: old.generation, reason: 'detach' }).then(finishStop, failStop)
    else finishStop()
    setMediaStatus('loading')
    return operation
  }

  let playbackReset: Promise<boolean> | undefined
  function resetAvatarPlayback(): Promise<boolean> {
    if (playbackReset) return playbackReset
    if (disposed || !protocolConfirmed) return Promise.resolve(false)
    // A fresh attachment reopens the default output while preserving the
    // voice socket, tracker, and conversation-owned binding UI.
    playbackReset = Promise.resolve().then(async () => {
      await detachMedia()
      if (disposed) return false
      await attachMedia()
      return !disposed && !!target && mediaHealthy
    }).finally(() => {
      playbackReset = undefined
      if (pendingOutputReset && !disposed && protocolConfirmed) {
        pendingOutputReset = false
        if (mediaStatus === 'failed') recoverFailedMedia()
        else void resetAvatarPlayback().catch(() => {})
      } else {
        pendingOutputReset = false
      }
    })
    return playbackReset
  }

  async function handleTool(value: unknown) {
    if (!isFrontendToolCall(value) || value.session_id !== sessionId || !toolHandler) return
    const epoch = acknowledgedEpoch
    let result
    try { result = await toolHandler(value) } catch { result = FRONTEND_TOOL_FAILURE }
    if (result === undefined || disposed || epoch !== acknowledgedEpoch) return
    let encoded: string
    try {
      const frame = { type: 'tool.result', session_id: value.session_id, turn_id: value.turn_id,
        call_id: value.call_id, ...sanitizeFrontendToolResult(result) }
      encoded = JSON.stringify(frame)
      if (!isSerializedFrontendToolResult(JSON.parse(encoded), value)) throw new Error('invalid frontend result')
    } catch {
      encoded = JSON.stringify({ type: 'tool.result', session_id: value.session_id, turn_id: value.turn_id,
        call_id: value.call_id, ...FRONTEND_TOOL_FAILURE })
    }
    sendFrame(encoded)
  }

  function fail(error: Error) {
    if (disposed) return
    rejectReady(error)
    rejectFailure(error)
    void close().catch(() => {})
  }
  function protocolError(detail: string) { fail(new VoiceProtocolError(`voice protocol handshake failed: ${detail}`)) }

  ws.onmessage = event => {
    if (disposed) return
    if (typeof event.data !== 'string') {
      if (canonical === undefined || !protocolConfirmed) { protocolError('binary input before version acknowledgement'); return }
      evt.emit('audio', event.data) // never play paired PCM here
      return
    }
    let message: { type: string, [key: string]: any }
    try {
      const parsed = JSON.parse(event.data)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.type !== 'string') throw new Error('invalid frame')
      message = parsed
    } catch {
      if (canonical === undefined) protocolError('invalid initial voice client frame')
      return
    }
    if (message.type === 'error' && message.code === 'handshake_rejected') { protocolError('client rejected session.start'); return }
    if (message.type === 'error' && !protocolConfirmed) {
      fail(new Error(typeof message.message === 'string' && message.message ? message.message : 'voice client startup failed'))
      return
    }
    if (canonical === undefined) {
      if (message.type !== 'dh_2d_session_ready' || typeof message.session_id !== 'string'
          || !message.session_id || message.session_id === '.' || message.session_id === '..') {
        protocolError('canonical DH2D session-ready expected'); return
      }
      localMediaVersion = message.local_media_version === 3 ? 3 : 2
      canonical = message.session_id
      void attachMedia().catch(error => fail(error instanceof Error ? error : new Error('media retirement failed')))
      return
    }
    if (message.type === 'session.state') {
      if (!startSent || message.session_id !== sessionId || message.state !== 'connected'
          || message.protocol_version !== PROTOCOL_VERSION) { protocolError('invalid versioned session.state'); return }
      const offeredService = 'service_snapshot' in message || 'state_epoch' in message
      const negotiated = message.service_snapshot === 'v1' && typeof message.state_epoch === 'string'
        && !!message.state_epoch && Number.isSafeInteger(message.generation) && message.generation >= 0
      if (offeredService && !negotiated) { protocolError('malformed service snapshot acknowledgement'); return }
      if (acknowledgedEpoch && (!negotiated || message.generation <= acknowledgedGeneration
          || message.state_epoch === acknowledgedEpoch)) return
      protocolConfirmed = true
      input.synchronize()
      if (negotiated) {
        rejectPendingSubmissions(new Error('Text acceptance unknown: voice service execution changed.'))
        acknowledgedEpoch = message.state_epoch
        acknowledgedGeneration = message.generation
      }
      const previousNegotiation = adapter.serviceNegotiated()
      adapter.ingest(message)
      snapshots.publish(adapter.snapshot())
      if (disposed) return
      if (previousNegotiation !== negotiated) evt.emit('serviceNegotiated', negotiated)
      if (disposed) return
      const early = outbound.splice(0)
      if (!negotiated) for (const frame of early) ws.send(frame)
      resolveReady()
      return
    }
    if (!protocolConfirmed) { protocolError('expected versioned session.state acknowledgement'); return }
    if (message.session_id === sessionId && typeof message.request_id === 'string') {
      const pending = pendingSubmissions.get(message.request_id)
      if (pending && (message.type === 'error' || message.type === pending.reply)
          && (message.type !== 'text.accepted' || typeof message.turn_id === 'string')) {
        clearPendingSubmission(message.request_id)
        if (commandFailed(message)) {
          pending.reject(new Error(typeof message.message === 'string' ? message.message : 'Voice submission was refused.'))
        } else pending.resolve()
      }
    }
    if (message.type === 'audio.output.start' && message.session_id === sessionId
        && typeof message.turn_id === 'string' && message.turn_id) {
      const turnId = message.turn_id
      if (adapter.serviceNegotiated() && !accepted.has(turnId) && outputGeneration.get(turnId) !== acknowledgedGeneration) {
        outputGeneration.set(turnId, acknowledgedGeneration)
        reported.delete(turnId)
        tracker.readmitOutput(turnId)
      }
      if (!reported.has(turnId)) accepted.add(turnId)
    }
    if (message.type === 'playback.lifecycle') {
      const turn = message.turn_id
      const reason = message.reason
      if (message.session_id === sessionId && message.state === 'ended'
          && typeof turn === 'string' && accepted.has(turn)
          && (!adapter.serviceNegotiated() || message.generation === outputGeneration.get(turn))
          && (reason === 'played' || reason === 'stopped' || reason === 'owner_lost')) {
        reported.add(turn)
        accepted.delete(turn)
        tracker.endAcceptedTurn(turn)
        adapter.settleAvatarTurn(turn, reason)
      }
      return
    }
    if (message.type === 'playback.stop' && 'disposition' in message) {
      if (adapter.serviceNegotiated() && message.disposition === 'retire'
          && message.session_id === sessionId && typeof message.turn_id === 'string' && message.turn_id) {
        const turnId = message.turn_id
        reported.add(turnId)
        accepted.delete(turnId)
        tracker.endAcceptedTurn(turnId)
        adapter.settleAvatarTurn(turnId, 'stopped')
        if (target) stopMedia({ generation: target.generation, turnId, reason: 'interrupt' })
      }
      return
    }
    if (message.type === 'playback.stop' && (message.session_id === undefined || message.session_id === sessionId)) {
      const turnId = typeof message.turn_id === 'string' && message.turn_id ? message.turn_id : tracker.currentTurn()
      if (turnId !== undefined && (accepted.has(turnId) || tracker.currentTurn() === turnId)) {
        const generation = target?.generation
        if (generation) stopMedia({ generation, turnId, reason: 'interrupt' })
        // Native dispatch may synchronously apply B (and retire A). Always
        // retire the captured A, never whatever is current after that callback.
        const result = tracker.endAcceptedTurn(turnId)
        if (result.endedTurnId !== undefined) acknowledge(result.endedTurnId)
      }
    }
    if (message.type === 'tool.call') { void handleTool(message); return }
    input.ingest(message)
    const changes = adapter.ingest(message)
    if (message.type === 'session.snapshot') snapshots.publish(adapter.snapshot())
    if (!disposed) for (const adapted of changes) evt.emit('message', adapted)
  }
  ws.onclose = () => { if (!disposed) fail(new Error('voice client connection closed')) }
  ws.onerror = () => { if (!disposed) fail(new Error('voice client connection failed')) }

  function close(): Promise<void> {
    if (retirement) return retirement
    disposed = true // synchronous fence, before any asynchronous cleanup
    ++mediaStatusRevision
    mediaStatusListeners = []
    rejectReady(new Error('connection aborted'))
    target = undefined
    ws.onmessage = ws.onclose = ws.onerror = ws.onopen = null
    outbound.length = 0
    rejectPendingSubmissions(new Error('Voice connection closed before text acceptance.'))
    retirement = (async () => {
      const results = await Promise.allSettled([
        Promise.resolve().then(unsubscribeMedia),
        Promise.resolve().then(() => mediaDevices?.removeEventListener('devicechange', observeDeviceChange)),
        Promise.resolve().then(() => ws.close()),
        Promise.resolve().then(() => ownedBinding?.dispose()),
        Promise.resolve().then(() => input.dispose()),
        Promise.resolve().then(() => options.mediaHost.dispose()),
        mediaTransition,
        ...stops,
      ])
      const failed = results.find(result => result.status === 'rejected')
      if (failed?.status === 'rejected') throw failed.reason
    })()
    void retirement.catch(() => {})
    snapshots.publish(undefined)
    snapshots.unsubscribe()
    return retirement
  }

  return {
    ws, voice: adapter, ready, failure, attachMedia, detachMedia, close, resetAvatarPlayback, observeAudioOutputLifecycle,
    onSnapshot: snapshots.subscribe,
    get sessionId() { return canonical ?? '' },
    get connected() { return protocolConfirmed && !disposed },
    get transportOpen() { return protocolConfirmed && !disposed && ws.readyState === 1 },
    get mediaStatus() { return mediaStatus },
    get mediaFailureCause() { return lastMediaFailureCause },
    async send(message: DHInputMessage) {
      if (disposed) throw new Error('Trying to send message after connection is closed')
      await sendVoiceClientMessage({ send: data => {
        if (typeof data !== 'string') throw new TypeError('conversation controls must be text')
        sendFrame(data)
      } }, adapter, message, frame => {
        const tracked = frame.type === 'command' || (frame.type === 'text.input' && adapter.serviceNegotiated())
        if (protocolConfirmed && ws.readyState !== 1) throw new Error('Voice transport is closed.')
        if (!tracked) {
          sendFrame(JSON.stringify(frame))
          return
        }
        if (!protocolConfirmed) throw new Error('Voice transport is not ready.')
        const isNegotiatedTextInput = frame.type === 'text.input' && adapter.serviceNegotiated()
        const reply = frame.type === 'command' ? 'command.result' : 'text.accepted'
        return new Promise<void>((resolve, reject) => {
          pendingSubmissions.set(frame.request_id, { reply, resolve, reject, timer: undefined })
          const entry = pendingSubmissions.get(frame.request_id)!
          if (isNegotiatedTextInput) {
            entry.timer = setTimeout(() => {
              if (pendingSubmissions.get(frame.request_id) !== entry) return
              clearPendingSubmission(frame.request_id)
              const timeoutError = new Error('Text input acknowledgement timed out.')
              entry.reject(timeoutError)
              fail(new Error('Voice text acknowledgement timed out.'))
            }, TEXT_INPUT_ACK_TIMEOUT_MS)
          }
          try { ws.send(JSON.stringify(frame)) }
          catch (error) { clearPendingSubmission(frame.request_id); reject(error) }
        })
      })
    },
    on: ((event: keyof ConversationEvents, handler: (value: any) => void) => {
      if (event === 'mediaStatus') {
        if (disposed) return () => undefined
        mediaStatusListeners = [...mediaStatusListeners, handler]
        notifySubscriber(handler, mediaStatus)
        return () => offMediaStatus(handler)
      }
      const off = evt.on(event, handler)
      if (event === 'message' && protocolConfirmed && !disposed) adapter.replaySnapshot().forEach(value => notifySubscriber(handler, value))
      return off
    }) as typeof evt.on,
    off: ((event: keyof ConversationEvents, handler?: (value: any) => void) => {
      if (event === 'mediaStatus') offMediaStatus(handler)
      else if (handler) evt.off(event, handler)
      else evt.off(event)
    }) as typeof evt.off,
  }
}
