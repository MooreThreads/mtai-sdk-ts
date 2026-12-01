/** @jest-environment jsdom */
import { abortable, withChild } from '../abortable'
import { setConfig } from '../config'
import { createLogger } from '../log'
import { hooks } from '../hooks'
import { createDH2DSession } from './sessions'
import { globalDH2DSessions } from './hooks'
import { connect as connectLegacy } from './connections'
import {
  connectVoiceClient,
  disconnectVoiceClient,
  sendVoiceClientMessage,
  voiceClientWebSocketUrl,
  VoiceProtocolError,
} from './voiceConnections'
import { createVoiceMessageAdapter } from '../voice/adapter'
import type { VoiceSessionSnapshot } from '../voice/sessionSnapshot'
import * as voiceMicrophone from '../voice/microphone'
import { crc16 } from './turnStripe'

class FakeEventTarget {
  private readonly listeners = new Map<string, Set<(_: any) => void>>()
  addEventListener(event: string, listener: (_: any) => void) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set())
    this.listeners.get(event)!.add(listener)
  }
  removeEventListener(event: string, listener: (_: any) => void) {
    this.listeners.get(event)?.delete(listener)
  }
  dispatch(event: string, payload: any = {}) {
    this.listeners.get(event)?.forEach(listener => listener(payload))
  }
}

class FakeWebSocket extends FakeEventTarget {
  static instances: FakeWebSocket[] = []
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  readonly url: string
  readonly sent: any[] = []
  readonly prematureSends: any[] = []
  readyState = FakeWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((event: { data: any }) => void) | null = null
  onclose: (() => void) | null = null
  closed = false
  constructor(url: string) {
    super()
    this.url = url
    FakeWebSocket.instances.push(this)
  }
  send(data: any) {
    if (this.readyState !== FakeWebSocket.OPEN) {
      this.prematureSends.push(data)
      throw new Error(`premature websocket send while readyState=${this.readyState}`)
    }
    this.sent.push(data)
  }
  open() {
    if (this.readyState === FakeWebSocket.CONNECTING) {
      this.readyState = FakeWebSocket.OPEN
      this.onopen?.()
    }
  }
  close() {
    this.closed = true
    this.readyState = FakeWebSocket.CLOSED
  }
  receive(data: string | ArrayBuffer) { this.onmessage?.({ data }) }
}

class FakeRTCPeerConnection extends FakeEventTarget {
  static instances: FakeRTCPeerConnection[] = []
  readonly transceivers: { kind: string, direction: string }[] = []
  remoteDescription: any = undefined
  connectionState = 'new'
  iceGatheringState = 'complete'
  localDescription = { type: 'offer', sdp: 'offer-sdp' }
  closed = false
  constructor() {
    super()
    FakeRTCPeerConnection.instances.push(this)
  }
  addTransceiver(kind: string, init?: RTCRtpTransceiverInit) {
    this.transceivers.push({ kind, direction: init?.direction ?? 'sendrecv' })
  }
  addTrack() {}
  async createOffer() { return this.localDescription }
  async setLocalDescription() { }
  async setRemoteDescription(description: any) { this.remoteDescription = description }
  close() { this.closed = true }
}

class FakeMicrophoneStream {
  static instances: FakeMicrophoneStream[] = []
  readonly audioTracks: { stop: jest.Mock }[]
  constructor() {
    this.audioTracks = [{ stop: jest.fn() }]
    FakeMicrophoneStream.instances.push(this)
  }
  getAudioTracks() { return this.audioTracks }
}

class FakeMicrophoneAudioContext {
  static instances: FakeMicrophoneAudioContext[] = []
  readonly sampleRate: number
  state: 'running' | 'closed' = 'running'
  closed = false
  processor: {
    bufferSize: number
    onaudioprocess: ((event: any) => void) | undefined
    connect: jest.Mock
    disconnect: jest.Mock
  } | undefined
  source: { connect: jest.Mock; disconnect: jest.Mock } | undefined
  gain: { gain: { value: number }; connect: jest.Mock; disconnect: jest.Mock } | undefined
  readonly destination = {}
  constructor(sampleRate: number) {
    this.sampleRate = sampleRate
    FakeMicrophoneAudioContext.instances.push(this)
  }
  createMediaStreamSource() {
    this.source = { connect: jest.fn(), disconnect: jest.fn() }
    return this.source
  }
  createScriptProcessor(bufferSize: number) {
    this.processor = { bufferSize, onaudioprocess: undefined, connect: jest.fn(), disconnect: jest.fn() }
    return this.processor
  }
  createGain() {
    this.gain = { gain: { value: 1 }, connect: jest.fn(), disconnect: jest.fn() }
    return this.gain
  }
  async resume() { this.state = 'running' }
  async close() { this.closed = true; this.state = 'closed' }
}

const fetchCalls: { url: string, init: any }[] = []

function fakeVideo() {
  const video: any = new FakeEventTarget()
  video.videoWidth = 1280
  video.videoHeight = 720
  video.srcObject = null
  video.play = jest.fn()
  return video as HTMLVideoElement & FakeEventTarget
}

function receiveAvatarTracks() {
  const pc = FakeRTCPeerConnection.instances[FakeRTCPeerConnection.instances.length - 1]
  const stream = { id: 'native-media' }
  pc.dispatch('track', { track: { kind: 'video' }, streams: [stream] })
  pc.dispatch('track', { track: { kind: 'audio' }, streams: [stream] })
}

function fakeCover() {
  const drawImage = jest.fn()
  const cover: any = {
    width: 0,
    height: 0,
    style: { opacity: '0' },
    drawImage,
    getContext: () => ({ drawImage }),
  }
  return cover as HTMLCanvasElement & { drawImage: jest.Mock }
}

function stripeImageData(token: string): ImageData {
  const body = [2, 0, token.charCodeAt(0), token.charCodeAt(1)]
  const crc = crc16(Uint8Array.from(body))
  const payload = [...body, (crc >> 8) & 0xff, crc & 0xff]
  const bits: number[] = []
  for (const byte of payload) {
    for (let i = 7; i >= 0; i--) bits.push((byte >> i) & 1)
  }
  const data = new Uint8ClampedArray(64 * 12 * 4)
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 16; col++) {
      const bit = bits[row * 16 + col]
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
          const value = bit ? 235 : 16
          const i = ((row * 4 + y) * 64 + col * 4 + x) * 4
          data[i] = data[i + 1] = data[i + 2] = value
          data[i + 3] = 255
        }
      }
    }
  }
  return { data, width: 64, height: 12 } as ImageData
}

const logger = createLogger({
  debug: () => undefined,
  log: () => undefined,
  warn: () => undefined,
  error: () => undefined,
})

function createConfig(overrides: Record<string, any> = {}) {
  const { voiceClient, ...rest } = overrides
  return {
    sessionId: 'unused',
    audioInput: false,
    videoId: 'xiaomai',
    frameRate: 25,
    rtcConfiguration: {},
    reconnectInterval: 0,
    connectTimeout: 0,
    maxAudioVideoDurationDifference: 0,
    pingInterval: 0,
    pingTimeout: 0,
    voiceClient: {
      interaction_endpoint: 'ws://client:8300',
      dh2d_endpoint: 'http://dh2d-voice:32107',
      sessionId: 'voice-1',
      ...voiceClient,
    },
    ...rest,
  } as any
}

function setupGlobals() {
  const originalWebSocket = (globalThis as any).WebSocket
  const originalPc = (globalThis as any).RTCPeerConnection
  const originalFetch = (globalThis as any).fetch
  const originalRequester = hooks.dh2d.createAvatarFrameRequester
  const originalSampler = hooks.dh2d.createAvatarFrameSampler
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const originalAudioContext = (globalThis as any).AudioContext
  FakeWebSocket.instances = []
  FakeRTCPeerConnection.instances = []
  FakeMicrophoneStream.instances = []
  FakeMicrophoneAudioContext.instances = []
  fetchCalls.length = 0
  let frameCallback: (() => void) | undefined
  let sampledImage: ImageData | null = null
  let microphoneSampleRate = 16000
  let getUserMedia: jest.Mock = jest.fn(async () => new FakeMicrophoneStream())
  ;(globalThis as any).WebSocket = FakeWebSocket
  ;(globalThis as any).RTCPeerConnection = FakeRTCPeerConnection
  Object.defineProperty(globalThis, 'navigator', {
    value: { mediaDevices: { getUserMedia: (...args: any[]) => getUserMedia(...args) } },
    writable: true,
    configurable: true,
  })
  ;(globalThis as any).AudioContext = class extends FakeMicrophoneAudioContext {
    constructor() {
      super(microphoneSampleRate)
    }
  }
  ;(globalThis as any).fetch = async (url: any, init: any) => {
    fetchCalls.push({ url: String(url), init })
    return { json: async () => ({ type: 'answer', sdp: 'answer-sdp' }) }
  }
  hooks.dh2d.createAvatarFrameRequester = () => onFrame => {
    frameCallback = onFrame
    return () => { frameCallback = undefined }
  }
  hooks.dh2d.createAvatarFrameSampler = () => () => sampledImage
  const emitFrame = () => frameCallback?.()
  const setSample = (token: string | null) => { sampledImage = token ? stripeImageData(token) : null }
  const triggerMicrophone = (samples: Float32Array) => {
    const context = FakeMicrophoneAudioContext.instances[FakeMicrophoneAudioContext.instances.length - 1]
    context.processor!.onaudioprocess!({
      inputBuffer: { getChannelData: () => samples },
    })
  }
  const setMicrophoneSampleRate = (rate: number) => { microphoneSampleRate = rate }
  const setGetUserMedia = (mock: jest.Mock) => { getUserMedia = mock }
  const restore = () => {
    (globalThis as any).WebSocket = originalWebSocket
    ;(globalThis as any).RTCPeerConnection = originalPc
    ;(globalThis as any).fetch = originalFetch
    ;(globalThis as any).AudioContext = originalAudioContext
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator)
    }
    hooks.dh2d.createAvatarFrameRequester = originalRequester
    hooks.dh2d.createAvatarFrameSampler = originalSampler
  }
  return {
    emitFrame, setSample, triggerMicrophone, setMicrophoneSampleRate, setGetUserMedia, restore,
  }
}

const flushMicrotasks = async (times = 8) => {
  for (let i = 0; i < times; i++) {
    await Promise.resolve()
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

async function connectReady(config: any, video: any, canonicalSessionId = 'canonical-avatar', cover?: any,
  container?: HTMLElement, serviceEpoch?: string, showVoiceNotice?: (message?: string) => void) {
  const scope = abortable()
  const connecting = withChild(scope, child => connectVoiceClient(logger,
    { video, cover, container, showVoiceNotice } as any, config, child))
  await flushMicrotasks()
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]
  ws.open()
  await flushMicrotasks()
  ws.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: canonicalSessionId }))
  ws.receive(JSON.stringify({ type: 'session.state', session_id: config.voiceClient.sessionId || 'avatar-channel-session',
    state: 'connected', protocol_version: 3,
    ...(serviceEpoch ? { service_snapshot: 'v1', state_epoch: serviceEpoch, generation: 0 } : {}) }))
  await flushMicrotasks()
  const pc = FakeRTCPeerConnection.instances[FakeRTCPeerConnection.instances.length - 1]
  pc.dispatch('track', { track: { kind: 'video' }, streams: [{ id: 's' }] })
  pc.dispatch('track', { track: { kind: 'audio' }, streams: [{ id: 's' }] })
  video.dispatch('canplay')
  const connection = await connecting
  return { connection, ws, pc, scope }
}

function setupLegacyGc() {
  const createObjectURL = window.URL.createObjectURL
  const revokeObjectURL = window.URL.revokeObjectURL
  window.URL.createObjectURL = () => 'blob:gc'
  window.URL.revokeObjectURL = () => {}
  const createElement = document.createElement.bind(document)
  const spy = jest.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    if (tag !== 'img') return createElement(tag)
    const image: any = {}
    Object.defineProperty(image, 'src', { get: () => 'blob:gc', set() { queueMicrotask(() => image.onerror?.()) } })
    return image
  }) as any)
  return () => { spy.mockRestore(); window.URL.createObjectURL = createObjectURL; window.URL.revokeObjectURL = revokeObjectURL }
}

function setupRealSession(voice: boolean, video: any, audioInput: any = false) {
  const original = { ...hooks.dh2d }
  hooks.dh2d.defaultConfig = () => ({ ...createConfig({ connectTimeout: 60000 }), audioInput,
    voiceClient: voice ? createConfig().voiceClient : undefined })
  hooks.dh2d.getOrCreatePlayer = () => ({ video } as any)
  hooks.dh2d.untilFailed = async (_l, _c, _p, _config, scope) => new Promise<void>(resolve => scope.onabort(resolve))
  globalThis.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ logged_in: true, type: 'answer', sdp: 'answer' }) })) as any
  globalDH2DSessions.value = []
  return () => { Object.assign(hooks.dh2d, original); globalDH2DSessions.value = [] }
}

async function readyRealSession(video: any, serviceEpoch?: string) {
  await jest.advanceTimersByTimeAsync(0)
  const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]
  ws.open()
  ws.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'real' }))
  ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 3,
    ...(serviceEpoch ? { service_snapshot: 'v1', state_epoch: serviceEpoch, generation: 1 } : {}) }))
  await jest.advanceTimersByTimeAsync(0)
  const peers = FakeRTCPeerConnection.instances.filter(peer => peer.transceivers.some(track => track.kind === 'video'))
  const pc = peers[peers.length - 1]
  const videoTrack = { kind: 'video', readyState: 'live' }, audioTrack = { kind: 'audio', readyState: 'live' }
  const stream = { id: 'real', getVideoTracks: () => [videoTrack], getAudioTracks: () => [audioTrack] }
  pc.dispatch('track', { track: videoTrack, streams: [stream] })
  pc.dispatch('track', { track: audioTrack, streams: [stream] })
  video.dispatch('canplay')
  await jest.advanceTimersByTimeAsync(0)
  return { ws, pc }
}
test('public playback reset rebuilds only the owned video and coalesces concurrent callers', async () => {
  const globals = setupGlobals()
  jest.useFakeTimers()
  const video = fakeVideo()
  const restore = setupRealSession(true, video)
  const session = createDH2DSession(document.createElement('div'))
  const release = deferred<void>()
  try {
    expect(await session.resetAvatarPlayback()).toBe(false)
    const { ws, pc } = await readyRealSession(video, 'e')
    const stream = video.srcObject
    const load = jest.fn(() => expect(video.srcObject).toBeNull())
    video.load = load
    const play = video.play as jest.Mock
    play.mockImplementationOnce(() => {
      expect(video.srcObject).toBe(stream)
      return release.promise
    })
    const sent = [...ws.sent]
    const first = session.resetAvatarPlayback()
    const second = session.resetAvatarPlayback()
    await jest.advanceTimersByTimeAsync(0)
    expect(load).toHaveBeenCalledTimes(1)
    release.resolve()
    await expect(Promise.all([first, second])).resolves.toEqual([true, true])
    expect(video.srcObject).toBe(stream)
    expect(ws.sent).toEqual(sent)
    expect(ws.readyState).toBe(FakeWebSocket.OPEN)
    expect(pc.closed).toBe(false)

    const failure = new Error('output could not play')
    play.mockRejectedValueOnce(failure)
    await expect(session.resetAvatarPlayback()).rejects.toThrow(failure)
    expect(video.srcObject).toBe(stream)

    const delayed = deferred<void>()
    play.mockReturnValueOnce(delayed.promise)
    const retired = session.resetAvatarPlayback()
    await jest.advanceTimersByTimeAsync(0)
    const closing = session.close()
    await jest.advanceTimersByTimeAsync(0)
    await closing
    await expect(retired).resolves.toBe(false)
    delayed.reject(failure) // The orphaned native result is still observed.
  } finally {
    const cleanup = session.close()
    await jest.advanceTimersByTimeAsync(0)
    await cleanup
    restore()
    jest.useRealTimers()
    globals.restore()
  }
})

test('closing in the same turn as a public reset prevents media mutation', async () => {
  const globals = setupGlobals()
  jest.useFakeTimers()
  const video = fakeVideo()
  const restore = setupRealSession(true, video)
  const session = createDH2DSession(document.createElement('div'))
  try {
    await readyRealSession(video, 'e')
    const load = jest.fn()
    video.load = load
    const play = video.play as jest.Mock
    play.mockClear()
    const reset = session.resetAvatarPlayback()
    const closing = session.close()
    await jest.advanceTimersByTimeAsync(0)
    await closing
    expect(await reset).toBe(false)
    expect(load).not.toHaveBeenCalled()
    expect(play).not.toHaveBeenCalled()
  } finally {
    const cleanup = session.close()
    await jest.advanceTimersByTimeAsync(0)
    await cleanup
    restore()
    jest.useRealTimers()
    globals.restore()
  }
})

test('retired avatar snapshots cannot replace the new connection snapshot', async () => {
  const globals = setupGlobals()
  jest.useFakeTimers()
  const video = fakeVideo()
  const restore = setupRealSession(true, video)
  const connect = hooks.dh2d.connectVoiceClient
  const retired = deferred<void>()
  let deliverOld: ((value: VoiceSessionSnapshot | undefined) => void) | undefined
  hooks.dh2d.connectVoiceClient = async (...args) => {
    const result = await connect(...args)
    return { ...result, onSnapshot(listener) {
      deliverOld ??= listener
      return result.onSnapshot(listener)
    } }
  }
  hooks.dh2d.untilFailed = async (_l, _c, _p, _config, scope) =>
    Promise.race([retired.promise, new Promise<void>(resolve => scope.onabort(resolve))])
  const session = createDH2DSession(document.createElement('div'))
  const sendSnapshot = (ws: FakeWebSocket, epoch: string) => ws.receive(JSON.stringify({
    type: 'session.snapshot', session_id: 'voice-1', state_epoch: epoch, revision: 1,
    state: { service: { status: 'ready' }, conversation: { state: 'ended', phase: 'idle' },
      audio_input: { source: 'xunfei', status: 'ready', source_revision: 1, capture_turn_id: null } },
  }))
  try {
    const first = await readyRealSession(video, 'first')
    sendSnapshot(first.ws, 'first')
    const old = session.snapshot
    expect(old?.state_epoch).toBe('first')
    // Retire only the first transport, then wait for the replacement normally.
    hooks.dh2d.untilFailed = async (_l, _c, _p, _config, scope) => new Promise<void>(resolve => scope.onabort(resolve))
    retired.resolve()
    const second = await readyRealSession(video, 'second')
    sendSnapshot(second.ws, 'second')
    expect(session.snapshot?.state_epoch).toBe('second')
    deliverOld!(old)
    expect(session.snapshot?.state_epoch).toBe('second')
  } finally {
    const cleanup = session.close()
    await jest.advanceTimersByTimeAsync(0)
    await cleanup
    restore()
    jest.useRealTimers()
    globals.restore()
  }
})

test('public session send refuses pre-ack text and settles only its own client receipt', async () => {
  const globals = setupGlobals()
  jest.useFakeTimers()
  const video = fakeVideo()
  const restore = setupRealSession(true, video)
  const session = createDH2DSession({} as HTMLElement)
  try {
    const early = expect(session.send({ type: 'input', text: 'before ack' })).rejects.toThrow('not submitted')
    const { ws } = await readyRealSession(video, 'e')
    await early
    const receive = (value: object) => ws.receive(JSON.stringify({ session_id: 'voice-1', ...value }))
    receive({ type: 'session.snapshot', state_epoch: 'e', revision: 1, state: {
      service: { status: 'ready' }, conversation: { state: 'ended', phase: 'idle' },
      audio_input: { source: null, status: 'unavailable', source_revision: 0, capture_turn_id: null },
    } })
    const textFrames = () => ws.sent.map((item: string) => JSON.parse(item)).filter(frame => frame.type === 'text.input')
    expect(textFrames()).toEqual([])
    const refused = expect(session.send({ type: 'input', text: 'try now' })).rejects.toThrow('busy')
    receive({ type: 'error', request_id: textFrames()[0].request_id, message: 'busy' })
    await refused
    const accepted = expect(session.send({ type: 'input', text: 'fresh' })).resolves.toBeUndefined()
    receive({ type: 'text.accepted', turn_id: '01', request_id: textFrames()[1].request_id })
    await accepted
    expect(textFrames().map(frame => frame.text)).toEqual(['try now', 'fresh'])
  } finally {
    const cleanup = session.close()
    await jest.advanceTimersByTimeAsync(0)
    await cleanup
    restore()
    jest.useRealTimers()
    globals.restore()
  }
})

test('negotiated service loss keeps the attached peer and rejects unaccepted text', async () => {
  const globals = setupGlobals()
  try {
    const video = fakeVideo()
    const container = document.createElement('div')
    const { connection, ws, pc, scope } = await connectReady(createConfig(), video, 'canonical-avatar', undefined, container, 'e')
    try {
      const receive = (value: object) => ws.receive(JSON.stringify({ session_id: 'voice-1', ...value }))
      const snapshot = (revision: number, service: object, epoch = 'e') => receive({
        type: 'session.snapshot', state_epoch: epoch, revision,
        state: { service, conversation: { state: 'ended', phase: 'idle' },
          audio_input: { source: null, status: 'unavailable', source_revision: 0, capture_turn_id: null } },
      })
      const send = (text: string) => connection.sendVoice!({ type: 'input', text })
      await expect(send('before readiness')).rejects.toThrow('Service unavailable')
      snapshot(1, { status: 'ready' })
      const racing = send('racing refusal')
      const rejection = expect(racing).rejects.toThrow('not accepted')
      const first = JSON.parse(ws.sent[ws.sent.length - 1] as string)
      receive({ type: 'error', request_id: first.request_id, message: 'not accepted' })
      await rejection
      snapshot(2, { status: 'unavailable', reason: 'service_fault' })
      expect(container.textContent).toContain('服务暂不可用，正在加紧修复')
      snapshot(1, { status: 'ready' })
      snapshot(3, { status: 'ready' }, 'stale')
      expect(container.textContent).toContain('服务暂不可用，正在加紧修复')
      expect(connection.pc).toBe(pc)
      expect(ws.readyState).toBe(FakeWebSocket.OPEN)
      receive({ type: 'session.state', state: 'connected', protocol_version: 3, service_snapshot: 'v1', state_epoch: 'e', generation: 0 })
      snapshot(1, { status: 'ready' })
      expect(container.textContent).toContain('服务暂不可用，正在加紧修复')
      receive({ type: 'session.state', state: 'connected', protocol_version: 3, service_snapshot: 'v1', state_epoch: 'next', generation: 1 })
      snapshot(1, { status: 'ready' }, 'next')
      receive({ type: 'session.state', state: 'connected', protocol_version: 3, service_snapshot: 'v1', state_epoch: 'e', generation: 0 })
      snapshot(4, { status: 'unavailable', reason: 'service_fault' })
      expect(container.textContent).not.toContain('服务暂不可用，正在加紧修复')
      const accepted = send('fresh request')
      const second = JSON.parse(ws.sent[ws.sent.length - 1] as string)
      receive({ type: 'text.accepted', request_id: second.request_id, turn_id: '01' })
      await expect(accepted).resolves.toBeUndefined()
      expect(ws.sent.map(value => typeof value === 'string' && JSON.parse(value))
        .filter(frame => frame && frame.type === 'text.input').map(frame => frame.text)).toEqual(['racing refusal', 'fresh request'])
      snapshot(2, { status: 'unavailable', reason: 'local_network' }, 'next')
      expect(container.textContent).toContain('本地网络异常，请检查网络连接')
    } finally {
      scope.abort()
      await connection.dispose()
      expect(container.textContent).not.toContain('本地网络异常，请检查网络连接')
    }
  } finally {
    globals.restore()
  }
})

test('public session observes accepted snapshots, replays current state, and clears it on a new execution', async () => {
  const globals = setupGlobals()
  jest.useFakeTimers()
  const video = fakeVideo()
  const restore = setupRealSession(true, video)
  const session = createDH2DSession({} as HTMLElement)
  const observed = jest.fn()
  session.on('snapshot', observed)
  try {
    const { ws } = await readyRealSession(video, 'e')
    const receive = (value: object) => ws.receive(JSON.stringify({ session_id: 'voice-1', ...value }))
    const snapshot = (revision: number, source: 'frontend' | 'xunfei', epoch = 'e') => ({
      type: 'session.snapshot', state_epoch: epoch, revision, state: {
        conversation: { state: 'ended', phase: 'idle' }, service: { status: 'ready' },
        audio_input: { source, status: 'ready', source_revision: revision, capture_turn_id: null },
      },
    })
    expect(observed.mock.calls).toEqual([[undefined]])
    const first = snapshot(1, 'frontend')
    receive(first)
    expect(session.snapshot).toEqual({ session_id: 'voice-1', ...first })
    expect(Object.isFrozen(session.snapshot?.state.audio_input)).toBe(true)
    const late = jest.fn()
    const unsubscribe = session.on('snapshot', late)
    expect(late).toHaveBeenCalledWith(session.snapshot)
    receive(snapshot(1, 'xunfei'))
    receive(snapshot(2, 'xunfei', 'foreign'))
    receive({ ...snapshot(2, 'xunfei'), session_id: 'foreign' })
    expect(late).toHaveBeenCalledTimes(1)
    receive(snapshot(2, 'xunfei'))
    expect(late).toHaveBeenLastCalledWith(session.snapshot)
    expect(session.snapshot?.state.audio_input.source).toBe('xunfei')
    unsubscribe()
    receive({ type: 'session.state', state: 'connected', protocol_version: 3,
      service_snapshot: 'v1', state_epoch: 'next', generation: 2 })
    expect(session.snapshot).toBeUndefined()
    expect(observed).toHaveBeenLastCalledWith(undefined)
    receive(snapshot(3, 'xunfei'))
    expect(session.snapshot).toBeUndefined()
    receive(snapshot(1, 'frontend', 'next'))
    expect(observed).toHaveBeenLastCalledWith(session.snapshot)
    expect(session.snapshot?.state_epoch).toBe('next')
    expect(late).toHaveBeenCalledTimes(2)
  } finally {
    const cleanup = session.close()
    await jest.advanceTimersByTimeAsync(0)
    await cleanup
    restore()
    jest.useRealTimers()
    globals.restore()
  }
  expect(session.snapshot).toBeUndefined()
  expect(observed).toHaveBeenLastCalledWith(undefined)
})

test('a throwing snapshot listener cannot prevent invalidation or session cleanup', async () => {
  const globals = setupGlobals()
  jest.useFakeTimers()
  const video = fakeVideo()
  const restore = setupRealSession(true, video)
  const disposePlayer = jest.fn()
  const disconnect = jest.spyOn(hooks.dh2d, 'disconnectVoiceClient')
  hooks.dh2d.getOrCreatePlayer = () => ({ video, dispose: disposePlayer } as any)
  const session = createDH2DSession({} as HTMLElement)
  const observed = jest.fn()
  try {
    const { ws } = await readyRealSession(video, 'e')
    ws.receive(JSON.stringify({ type: 'session.snapshot', session_id: 'voice-1', state_epoch: 'e', revision: 1,
      state: {
        service: { status: 'ready' }, conversation: { state: 'ended', phase: 'idle' },
        audio_input: { source: 'frontend', status: 'ready', source_revision: 1, capture_turn_id: null },
      },
    }))
    expect(session.snapshot).toBeDefined()
    session.on('snapshot', value => { if (!value) throw new Error('consumer failed') })
    session.on('snapshot', observed)
    const closing = session.close()
    await jest.advanceTimersByTimeAsync(0)
    await closing
    await session.close()
    expect(observed).toHaveBeenLastCalledWith(undefined)
    expect(session.snapshot).toBeUndefined()
    expect(ws.readyState).toBe(FakeWebSocket.CLOSED)
    expect(disconnect).toHaveBeenCalledTimes(1)
    expect(disposePlayer).toHaveBeenCalledTimes(1)
  } finally {
    const cleanup = session.close()
    await jest.advanceTimersByTimeAsync(0)
    await cleanup
    disconnect.mockRestore()
    restore()
    jest.useRealTimers()
    globals.restore()
  }
})

test('closing from a snapshot listener does not deliver retired status to the app', async () => {
  const globals = setupGlobals()
  jest.useFakeTimers()
  const video = fakeVideo()
  const restore = setupRealSession(true, video)
  const session = createDH2DSession({} as HTMLElement)
  const message = jest.fn()
  const observed = jest.fn()
  let closing: Promise<void> | undefined
  try {
    const { ws } = await readyRealSession(video, 'e')
    session.on('message', message)
    session.on('snapshot', value => { if (value) closing = session.close() })
    session.on('snapshot', observed)
    ws.receive(JSON.stringify({ type: 'session.snapshot', session_id: 'voice-1', state_epoch: 'e', revision: 1,
      state: {
        service: { status: 'ready' }, conversation: { state: 'ended', phase: 'idle' },
        audio_input: { source: 'frontend', status: 'ready', source_revision: 1, capture_turn_id: null },
      },
    }))
    expect(closing).toBeDefined()
    expect(session.snapshot).toBeUndefined()
    expect(observed.mock.calls).toEqual([[undefined], [undefined]])
    expect(message).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(0)
    await closing
    expect(ws.readyState).toBe(FakeWebSocket.CLOSED)
  } finally {
    const cleanup = session.close()
    await jest.advanceTimersByTimeAsync(0)
    await cleanup
    restore()
    jest.useRealTimers()
    globals.restore()
  }
})

test.each([false, true])('shows and clears a nonfatal microphone warning (service snapshots: %s)', async (negotiated) => {
  const globals = setupGlobals()
  try {
    const container = document.createElement('div')
    const { connection, ws, pc, scope } = await connectReady(createConfig({ audioInput: true }), fakeVideo(),
      'canonical-avatar', undefined, container, negotiated ? 'e' : undefined)
    const warning = '麦克风初始化失败，请检查系统输入设备和麦克风权限'
    const badges = () => container.querySelectorAll('[role="status"], [role="alert"]')
    const snapshot = (revision: number, status: string, options: { epoch?: string, session?: string,
      code?: string, service?: object } = {}) => ws.receive(JSON.stringify({
      type: 'session.snapshot', session_id: options.session ?? 'voice-1', state_epoch: options.epoch ?? 'e', revision,
      state: {
        ...(negotiated ? { service: options.service ?? { status: 'ready' } } : {}),
        conversation: { state: 'ended', phase: 'idle' },
        audio_input: { source: 'frontend', status, source_revision: 1, capture_turn_id: null,
          ...(options.code ? { error_code: options.code } : {}) },
      },
    }))
    try {
      snapshot(1, 'preparing')
      expect(container.textContent).not.toContain(warning)
      snapshot(2, 'error', { code: 'initialization_failed' })
      expect(badges()).toHaveLength(1)
      expect(badges()[0].textContent).toContain(warning)
      const microphoneIcon = badges()[0].querySelector('svg')
      expect(microphoneIcon).not.toBeNull()
      snapshot(1, 'ready')
      snapshot(3, 'ready', { epoch: 'stale' })
      snapshot(3, 'ready', { session: 'foreign' })
      expect(container.querySelector('[role="status"]')?.textContent).toContain(warning)
      expect(connection.pc).toBe(pc)
      expect(ws.readyState).toBe(FakeWebSocket.OPEN)
      const sent = connection.sendVoice!({ type: 'input', text: 'still usable' })
      const frame = JSON.parse(ws.sent[ws.sent.length - 1] as string)
      expect(frame.type).toBe('text.input')
      if (negotiated) ws.receive(JSON.stringify({ type: 'text.accepted', session_id: 'voice-1',
        request_id: frame.request_id, turn_id: '01' }))
      await sent
      snapshot(3, 'ready')
      expect(container.textContent).not.toContain(warning)
      snapshot(4, 'error', { code: 'initialization_failed' })
      if (negotiated) {
        snapshot(5, 'error', { code: 'initialization_failed', service: { status: 'unavailable', reason: 'service_fault' } })
        expect(badges()).toHaveLength(1)
        expect(container.textContent).toContain('服务暂不可用，正在加紧修复')
        expect(container.textContent).not.toContain(warning)
        expect(microphoneIcon?.isEqualNode(badges()[0].querySelector('svg'))).toBe(true)
        snapshot(6, 'error', { code: 'initialization_failed' })
        expect(container.querySelector('[role="status"]')?.textContent).toContain(warning)
        ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected',
          protocol_version: 3, service_snapshot: 'v1', state_epoch: 'next', generation: 1 }))
        expect(container.textContent).not.toContain(warning)
        snapshot(1, 'error', { epoch: 'next', code: 'initialization_failed' })
      }
      expect(container.querySelector('[role="status"]')?.textContent).toContain(warning)
    } finally {
      scope.abort()
      await connection.dispose()
    }
    expect(container.textContent).not.toContain(warning)
  } finally {
    globals.restore()
  }
})

test('shows an ASR outage in the shared badge without changing voice readiness', async () => {
  const globals = setupGlobals()
  try {
    const container = document.createElement('div')
    const { connection, ws, scope } = await connectReady(createConfig({ audioInput: true }), fakeVideo(),
      'canonical-avatar', undefined, container, 'e')
    const warning = '语音识别服务暂不可用，请稍后重试。'
    const receive = (event: object) => ws.receive(JSON.stringify({ session_id: 'voice-1', ...event }))
    const badge = () => container.querySelector('[data-mtai-player-error]')
    const snapshot = (revision: number, extra: object = {}) => receive({
      type: 'session.snapshot', state_epoch: 'e', revision, state: {
        service: { status: 'ready' }, conversation: { state: 'ended', phase: 'idle' },
        audio_input: { source: 'xunfei', status: 'ready', source_revision: 1, capture_turn_id: null,
          wake_hint: 'wake_event_not_observed' },
        ...extra,
      },
    })
    try {
      const outage = { asr_error: 'provider_failure' }
      snapshot(1, { asr_error: 'untrusted raw message' })
      expect(badge()?.textContent).toContain('无法收到唤醒事件，请重启设备。')
      snapshot(2, outage)
      expect(container.querySelectorAll('[data-mtai-player-error]')).toHaveLength(1)
      expect(badge()?.getAttribute('role')).toBe('status')
      expect(badge()?.textContent).toContain(warning)
      receive({ type: 'turn.end', turn_id: '00', output_byte_total: 0 })
      snapshot(1) // A stale snapshot cannot clear the outage.
      expect(badge()?.textContent).toContain(warning)
      const typed = connection.sendVoice!({ type: 'input', text: 'still usable' })
      const frame = JSON.parse(ws.sent[ws.sent.length - 1] as string)
      expect(frame.type).toBe('text.input')
      receive({ type: 'text.accepted', request_id: frame.request_id, turn_id: '01' })
      await typed
      snapshot(3, { ...outage, service: { status: 'unavailable', reason: 'service_fault' } })
      expect(badge()?.textContent).toContain('服务暂不可用，正在加紧修复')
      snapshot(4, outage)
      expect(badge()?.textContent).toContain(warning)
      snapshot(5)
      expect(badge()?.textContent).toContain('无法收到唤醒事件，请重启设备。')
      expect(badge()?.textContent).not.toContain(warning)
    } finally {
      scope.abort()
      await connection.dispose()
    }
  } finally {
    globals.restore()
  }
})

test('shows a TTS outage in the shared badge and respects precedence until cleared', async () => {
  const globals = setupGlobals()
  try {
    const container = document.createElement('div')
    const { connection, ws, scope } = await connectReady(createConfig({ audioInput: true }), fakeVideo(),
      'canonical-avatar', undefined, container, 'e')
    const ttsWarning = '语音合成服务暂不可用，请稍后重试。'
    const asrWarning = '语音识别服务暂不可用，请稍后重试。'
    const receive = (event: object) => ws.receive(JSON.stringify({ session_id: 'voice-1', ...event }))
    const badge = () => container.querySelector('[data-mtai-player-error]')
    const snapshot = (revision: number, extra: object = {}) => receive({
      type: 'session.snapshot', state_epoch: 'e', revision, state: {
        service: { status: 'ready' }, conversation: { state: 'ended', phase: 'idle' },
        audio_input: { source: 'xunfei', status: 'ready', source_revision: 1, capture_turn_id: null,
          wake_hint: 'wake_event_not_observed' },
        ...extra,
      },
    })
    try {
      const outage = { tts_error: 'provider_failure' }
      snapshot(1, { tts_error: 'untrusted raw message' })
      expect(badge()?.textContent).toContain('无法收到唤醒事件，请重启设备。')
      snapshot(2, outage)
      expect(container.querySelectorAll('[data-mtai-player-error]')).toHaveLength(1)
      expect(badge()?.getAttribute('role')).toBe('status')
      expect(badge()?.textContent).toContain(ttsWarning)
      snapshot(3, { ...outage, asr_error: 'provider_failure' })
      expect(badge()?.textContent).toContain(asrWarning)
      snapshot(4, { ...outage, service: { status: 'unavailable', reason: 'service_fault' } })
      expect(badge()?.textContent).toContain('服务暂不可用，正在加紧修复')
      snapshot(5, outage)
      expect(badge()?.textContent).toContain(ttsWarning)
      snapshot(6)
      expect(badge()?.textContent).toContain('无法收到唤醒事件，请重启设备。')
      expect(badge()?.textContent).not.toContain(ttsWarning)
    } finally {
      scope.abort()
      await connection.dispose()
    }
  } finally {
    globals.restore()
  }
})

test('a failing notice hook cannot interrupt snapshot delivery or connection teardown', async () => {
  const globals = setupGlobals()
  try {
    const video = fakeVideo()
    const render = jest.fn(() => { throw new Error('custom presentation failed') })
    const { connection, ws, scope } = await connectReady(createConfig(), video,
      'canonical-avatar', undefined, undefined, 'e', render)
    const observe = jest.fn()
    connection.onSnapshot(observe)
    try {
      ws.receive(JSON.stringify({ type: 'session.snapshot', session_id: 'voice-1', state_epoch: 'e', revision: 1,
        state: { service: { status: 'ready' }, conversation: { state: 'ended', phase: 'idle' },
          audio_input: { source: 'frontend', status: 'error', source_revision: 1, capture_turn_id: null,
            error_code: 'initialization_failed' },
        },
      }))
      expect(render).toHaveBeenCalledWith(expect.stringContaining('麦克风初始化失败'))
      expect(observe).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 1 }))
      await connection.dispose()
      expect(render).toHaveBeenLastCalledWith(undefined)
      expect(observe).toHaveBeenLastCalledWith(undefined)
      expect(video.srcObject).toBeNull()
      expect(ws.readyState).toBe(FakeWebSocket.CLOSED)
    } finally {
      scope.abort()
      await connection.dispose()
    }
  } finally {
    globals.restore()
  }
})

test('Xunfei hints and outages use one badge without changing input readiness', async () => {
  const globals = setupGlobals()
  try {
    const container = document.createElement('div')
    const { connection, ws, scope } = await connectReady(createConfig({ audioInput: true }), fakeVideo(),
      'canonical-avatar', undefined, container, 'e')
    const project = (revision: number, hint?: string, source = 'xunfei', service = { status: 'ready' } as object) => ws.receive(JSON.stringify({
      type: 'session.snapshot', session_id: 'voice-1', state_epoch: 'e', revision,
      state: { service, conversation: { state: 'ended', phase: 'idle' },
        audio_input: { source, status: 'ready', source_revision: 1, capture_turn_id: null, wake_hint: hint },
      },
    }))
    const badges = () => container.querySelectorAll('[role="status"]')
    const badge = () => badges()[0] ?? null
    const message = '无法收到唤醒事件，请重启设备。'
    const before = ws.sent.length
    try {
      project(1, 'wake_event_not_observed')
      expect(badges()).toHaveLength(1)
      expect(badge()?.textContent).toContain(message)
      const wakeIcon = badge()?.querySelector('svg')
      expect(wakeIcon).toBeTruthy()
      const late = jest.fn()
      const unobserve = connection.onSnapshot(late)
      expect(late).toHaveBeenLastCalledWith(expect.objectContaining({ state: expect.objectContaining({
        audio_input: expect.objectContaining({ status: 'ready', wake_hint: 'wake_event_not_observed' }),
      }) }))
      project(2, 'wake_publisher_unavailable')
      expect(badge()?.textContent).toContain(message)
      project(1)
      expect(badge()?.textContent).toContain(message)
      project(3, 'wake_publisher_unavailable', 'xunfei', { status: 'unavailable', reason: 'service_fault' })
      expect(badges()).toHaveLength(1)
      expect(badge()?.textContent).toContain('服务暂不可用，正在加紧修复')
      expect(badge()?.textContent).not.toContain(message)
      expect(wakeIcon?.isEqualNode(badge()?.querySelector('svg') ?? null)).toBe(true)
      project(4, 'wake_publisher_unavailable')
      expect(badges()).toHaveLength(1)
      expect(badge()?.textContent).toContain(message)
      project(5)
      expect(badge()).toBeNull()
      project(6, 'future_hint')
      expect(badge()).toBeNull()
      expect(late).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 6 }))
      project(7, 'wake_event_not_observed', 'frontend')
      expect(badge()).toBeNull()
      expect(ws.sent).toHaveLength(before)
      expect(ws.readyState).toBe(FakeWebSocket.OPEN)
      unobserve()
    } finally {
      scope.abort()
      await connection.dispose()
    }
  } finally {
    globals.restore()
  }
})

describe('version-only handshake', () => {
  test('native/media readiness still waits for a matching client acknowledgement on every connection', async () => {
    const globals = setupGlobals()
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const scope = abortable()
        const video = fakeVideo()
        let ready = false
        const connecting = withChild(scope, child => connectVoiceClient(logger, { video }, createConfig(), child))
        const settled = connecting.then(() => { ready = true }, () => undefined)
        try {
          await flushMicrotasks()
          const ws = FakeWebSocket.instances[attempt]
          ws.open()
          await flushMicrotasks()
          ws.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: `native-${attempt}` }))
          receiveAvatarTracks()
          video.dispatch('canplay')
          await flushMicrotasks()
          await flushMicrotasks()
          expect(ready).toBe(false)
          expect(ws.sent.map(value => JSON.parse(value))).toEqual([
            { type: 'session.start', session_id: 'voice-1', protocol_version: 3 },
          ])
          ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 3 }))
          const connection = await connecting
          expect(connection.sessionId).toBe(`native-${attempt}`)
          await disconnectVoiceClient(logger, connection, { video }, abortable())
        } finally {
          scope.abort()
          await settled
        }
      }
    } finally {
      globals.restore()
    }
  })

  test.each([
    {}, { protocol_version: 1 }, { protocol_version: '3' }, { protocol_version: true },
    { protocol_version: 3, session_id: 'foreign' },
  ])('fails explicitly without retrying an invalid acknowledgement %j', async fields => {
    const globals = setupGlobals()
    const scope = abortable()
    const video = fakeVideo()
    let failure: Error | undefined
    const connecting = withChild(scope, child => connectVoiceClient(logger, { video }, createConfig(), child))
    const settled = connecting.catch(error => { failure = error })
    try {
      await flushMicrotasks()
      const ws = FakeWebSocket.instances[0]
      ws.open()
      await flushMicrotasks()
      ws.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'native' }))
      ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', ...fields }))
      video.dispatch('canplay')
      await flushMicrotasks()
      await flushMicrotasks()
      expect(failure?.message).toMatch(/voice protocol handshake/)
      expect(ws.closed).toBe(true)
      expect(FakeRTCPeerConnection.instances[0].closed).toBe(true)
      expect(FakeWebSocket.instances).toHaveLength(1)
      expect(FakeMicrophoneStream.instances).toHaveLength(0)
    } finally {
      scope.abort()
      await settled
      globals.restore()
    }
  })

  test('surfaces client handshake rejection before native setup without a compatibility retry', async () => {
    jest.useFakeTimers()
    const globals = setupGlobals()
    const scope = abortable()
    let failure: Error | undefined
    const connecting = withChild(scope, child => connectVoiceClient(logger, { video: fakeVideo() }, createConfig(), child))
    const settled = connecting.catch(error => { failure = error })
    try {
      await flushMicrotasks()
      const ws = FakeWebSocket.instances[0]
      ws.open()
      await flushMicrotasks()
      ws.receive(JSON.stringify({ type: 'error', code: 'handshake_rejected', message: 'protocol version 3 is required' }))
      await flushMicrotasks()
      await flushMicrotasks()
      expect(failure?.message).toBe('voice protocol handshake failed: protocol version 3 is required')
      expect(ws.closed).toBe(true)
      expect(fetchCalls).toEqual([])
    } finally {
      // Drain only the existing retry timer if the implementation regresses.
      jest.advanceTimersByTime(2000)
      await flushMicrotasks()
      scope.abort()
      await settled
      jest.useRealTimers()
      globals.restore()
    }
  })

  test.each([
    { type: 'audio.input.prepare', session_id: 'voice-1', state_epoch: 'e', source_revision: 1 },
    { type: 'tool.call', session_id: 'voice-1', turn_id: 't', call_id: 'c', name: 'bind_channel', arguments: {} },
  ])('does not execute %s before the version acknowledgement', async frame => {
    const globals = setupGlobals()
    const scope = abortable()
    const video = fakeVideo()
    const frontendToolHandler = jest.fn(async () => ({ ok: true, result: {} }))
    let failure: Error | undefined
    const connecting = withChild(scope, child => connectVoiceClient(logger, { video },
      createConfig({ audioInput: true, voiceClient: { frontendToolHandler } }), child))
    const settled = connecting.catch(error => { failure = error })
    try {
      await flushMicrotasks()
      const ws = FakeWebSocket.instances[0]
      ws.open()
      await flushMicrotasks()
      ws.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'native' }))
      ws.receive(JSON.stringify(frame))
      video.dispatch('canplay')
      await flushMicrotasks()
      await flushMicrotasks()
      expect(failure?.message).toMatch(/voice protocol handshake/)
      expect(FakeMicrophoneStream.instances).toHaveLength(0)
      expect(frontendToolHandler).not.toHaveBeenCalled()
      expect(ws.sent.map(value => JSON.parse(value)).map(value => value.type)).toEqual(['session.start'])
    } finally {
      scope.abort()
      await settled
      globals.restore()
    }
  })
  test('same-socket recovery validates the version before accepting a replacement snapshot epoch', async () => {
    const globals = setupGlobals()
    const video = fakeVideo()
    const { connection, ws, scope } = await connectReady(createConfig(), video)
    try {
      const messages: any[] = []
      connection.on('message', message => messages.push(message))
      const state = { conversation: { state: 'ended', phase: 'idle' },
        audio_input: { source: 'xunfei', status: 'ready', source_revision: 1, capture_turn_id: null } }
      ws.receive(JSON.stringify({ type: 'session.snapshot', session_id: 'voice-1', state_epoch: 'old', revision: 9, state }))
      ws.receive(JSON.stringify({ type: 'session.snapshot', session_id: 'voice-1', state_epoch: 'new', revision: 0, state }))
      expect(messages).toHaveLength(1)
      ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 3 }))
      ws.receive(JSON.stringify({ type: 'session.snapshot', session_id: 'voice-1', state_epoch: 'new', revision: 0, state }))
      expect(messages).toEqual([
        { type: 'status_change', status: 'sleeping' }, { type: 'status_change', status: 'sleeping' },
      ])
      expect(FakeMicrophoneStream.instances).toHaveLength(0)
      expect(ws.sent).toHaveLength(1)
    } finally {
      await disconnectVoiceClient(logger, connection, { video }, abortable())
      scope.abort()
      globals.restore()
    }
  })

  test('a mismatched recovery acknowledgement closes the already-connected transport', async () => {
    const globals = setupGlobals()
    const video = fakeVideo()
    const { connection, ws, pc, scope } = await connectReady(createConfig({ audioInput: true }), video)
    try {
      ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 1 }))
      ws.receive(JSON.stringify({ type: 'audio.input.prepare', session_id: 'voice-1', state_epoch: 'new', source_revision: 1 }))
      expect(ws.closed).toBe(true)
      expect(pc.closed).toBe(true)
      expect(FakeMicrophoneStream.instances).toHaveLength(0)
    } finally {
      await disconnectVoiceClient(logger, connection, { video }, abortable())
      scope.abort()
      globals.restore()
    }
  })
})

describe('protocol failure presentation', () => {
  test.each(['offer', 'input-stop'])('protocol rejection stays terminal when %s retirement crosses the attempt timeout', async phase => {
    jest.useFakeTimers()
    const globals = setupGlobals()
    const scope = abortable()
    const pending = deferred<any>()
    const entered = deferred<void>()
    const showError = jest.fn()
    const shutdownError = new Error('input shutdown failed')
    const logError = jest.fn()
    const testLogger = createLogger({ debug: logger.debug, log: logger.log, warn: logger.warn, error: logError })
    const stop = jest.fn(() => pending.promise)
    const microphoneFactory = phase === 'input-stop'
      ? jest.spyOn(voiceMicrophone, 'createVoiceMicrophone').mockReturnValue({
          ready: Promise.resolve(), stop, setOnPcm: jest.fn(),
        })
      : undefined
    if (phase === 'offer') {
      globalThis.fetch = jest.fn(async () => { entered.resolve(); return pending.promise }) as any
    }
    let settled = false
    let failure: unknown
    const result = connectVoiceClient(testLogger, { video: fakeVideo(), showError } as any,
      createConfig({ connectTimeout: 60000, audioInput: phase === 'input-stop' }), scope)
      .then(() => { settled = true }, error => { settled = true; failure = error })
    try {
      const ws = FakeWebSocket.instances[0]
      ws.open()
      ws.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'native' }))
      await jest.advanceTimersByTimeAsync(0)
      if (phase === 'offer') {
        await entered.promise
      } else {
        ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 3 }))
        ws.receive(JSON.stringify({ type: 'audio.input.prepare', session_id: 'voice-1', state_epoch: 'e', source_revision: 1 }))
        await jest.advanceTimersByTimeAsync(0)
        expect(microphoneFactory).toHaveBeenCalledTimes(1)
      }
      ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 1 }))
      await jest.advanceTimersByTimeAsync(60000)
      expect(settled).toBe(false)
      expect(ws.closed).toBe(true)
      expect(FakeWebSocket.instances).toHaveLength(1)
      expect(showError).toHaveBeenLastCalledWith(expect.stringContaining('protocol version 3'))
      if (phase === 'offer') pending.resolve({ json: async () => ({ type: 'answer', sdp: 'answer' }) })
      else pending.reject(shutdownError)
      await jest.advanceTimersByTimeAsync(2000)
      expect(FakeWebSocket.instances).toHaveLength(1)
      expect(settled).toBe(true)
      expect(failure).toBeInstanceOf(VoiceProtocolError)
      if (phase === 'input-stop') {
        expect(stop).toHaveBeenCalledTimes(1)
        expect(logError.mock.calls.flat()).toContain(shutdownError)
      }
    } finally {
      scope.abort()
      pending.resolve({ json: async () => ({ type: 'answer', sdp: 'answer' }) })
      await result
      microphoneFactory?.mockRestore()
      globals.restore()
      jest.useRealTimers()
    }
  })

  test('rejects recovery mismatch while media readiness is still pending after a valid acknowledgement', async () => {
    const globals = setupGlobals()
    const scope = abortable()
    const video = fakeVideo()
    let failure: Error | undefined
    const connecting = withChild(scope, child => connectVoiceClient(logger, { video }, createConfig(), child))
    const settled = connecting.catch(error => { failure = error })
    try {
      await flushMicrotasks()
      const ws = FakeWebSocket.instances[0]
      ws.open()
      await flushMicrotasks()
      ws.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'native' }))
      ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 3 }))
      await flushMicrotasks()
      // A prior version acknowledgement cannot consume the fatal-error path.
      // No canplay event has arrived, so connection setup is still pending.
      ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 1 }))
      await flushMicrotasks()
      await flushMicrotasks()
      expect(failure?.message ?? 'connection still pending').toMatch(/voice protocol handshake failed/)
      expect(ws.closed).toBe(true)
      expect(FakeRTCPeerConnection.instances[0].closed).toBe(true)
      expect(FakeWebSocket.instances).toHaveLength(1)
    } finally {
      scope.abort()
      await settled
      globals.restore()
    }
  })

  test.each(['initial', 'recovery'])('%s mismatch leaves a visible error and a failed SDK session without reconnecting', async phase => {
    const globals = setupGlobals()
    const originalHooks = { ...hooks.dh2d }
    const parent = document.createElement('div')
    document.body.append(parent)
    hooks.dh2d.defaultConfig = () => createConfig()
    hooks.dh2d.beforeConnectingSession = async () => undefined
    hooks.dh2d.afterClosingSession = async () => undefined
    const session = createDH2DSession(parent, createConfig())
    const video = parent.querySelector('video')!
    video.play = jest.fn()
    const statuses: string[] = []
    session.on('statuschange', status => statuses.push(status))
    try {
      await flushMicrotasks()
      const ws = FakeWebSocket.instances[0]
      ws.open()
      await flushMicrotasks()
      ws.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'native' }))
      // A browser may stay CLOSING while the peer delays its close reply.
      // Its send() then silently discards data instead of throwing.
      const send = ws.send.bind(ws)
      ws.close = () => { ws.closed = true; ws.readyState = FakeWebSocket.CLOSING }
      ws.send = data => { if (ws.readyState === FakeWebSocket.CLOSING) return; send(data) }
      if (phase === 'recovery') {
        ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 3 }))
        receiveAvatarTracks()
        video.dispatchEvent(new Event('canplay'))
        await flushMicrotasks()
        await flushMicrotasks()
        expect(session.status).toBe('connected')
      }
      ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 1 }))
      // Failure must reach the session without a transport-close notification.
      await flushMicrotasks()
      await flushMicrotasks()
      const alert = parent.querySelector('[role="alert"]')
      expect(alert?.textContent).toContain('protocol version 3')
      expect(alert?.textContent).toContain('received 1')
      expect(alert?.textContent).toMatch(/update.*client.*SDK/i)
      expect(session.status).toBe('failed')
      expect(statuses).toContain('failed')
      expect(statuses).not.toContain('reconnecting')
      expect(FakeWebSocket.instances).toHaveLength(1)
      expect(ws.closed).toBe(true)
      expect(FakeRTCPeerConnection.instances[0].closed).toBe(true)
      expect(FakeMicrophoneStream.instances).toHaveLength(0)
      await expect(Promise.resolve().then(() => session.send({ type: 'input', text: 'not admitted' }))).rejects.toThrow()
      ws.dispatch('close')
      await flushMicrotasks()
      expect(session.status).toBe('failed')
      expect(FakeWebSocket.instances).toHaveLength(1)
      await session.close()
      expect(parent.querySelector('[role="alert"]')).toBeNull()
    } finally {
      await session.close().catch(() => undefined)
      Object.assign(hooks.dh2d, originalHooks)
      parent.remove()
      globals.restore()
    }
  })

  test('ordinary socket closure still reconnects and delivers input on the replacement connection', async () => {
    const globals = setupGlobals()
    const originalHooks = { ...hooks.dh2d }
    const parent = document.createElement('div')
    document.body.append(parent)
    hooks.dh2d.defaultConfig = () => createConfig()
    hooks.dh2d.beforeConnectingSession = async () => undefined
    hooks.dh2d.afterClosingSession = async () => undefined
    const session = createDH2DSession(parent, createConfig())
    const video = parent.querySelector('video')!
    video.play = jest.fn()
    const statuses: string[] = []
    session.on('statuschange', status => statuses.push(status))
    try {
      await flushMicrotasks()
      const first = FakeWebSocket.instances[0]
      first.open()
      await flushMicrotasks()
      first.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'native-first' }))
      first.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 3 }))
      receiveAvatarTracks()
      video.dispatchEvent(new Event('canplay'))
      await flushMicrotasks(); await flushMicrotasks()
      expect(session.status).toBe('connected')
      first.close()
      first.onclose?.()
      first.dispatch('close')
      await flushMicrotasks(); await flushMicrotasks()
      expect(statuses).toContain('reconnecting')
      expect(FakeWebSocket.instances).toHaveLength(2)
      const next = FakeWebSocket.instances[1]
      next.open()
      await flushMicrotasks()
      next.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'native-next' }))
      next.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 3 }))
      receiveAvatarTracks()
      video.dispatchEvent(new Event('canplay'))
      await flushMicrotasks(); await flushMicrotasks()
      expect(session.status).toBe('connected')
      expect(statuses).not.toContain('failed')
      expect(parent.querySelector('[role="alert"]')).toBeNull()
      await session.send({ type: 'input', text: 'replacement input' })
      expect(next.sent.map(value => JSON.parse(value))).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'text.input', text: 'replacement input' }),
      ]))
    } finally {
      await session.close().catch(() => undefined)
      Object.assign(hooks.dh2d, originalHooks)
      parent.remove()
      globals.restore()
    }
  })
})

describe('connectVoiceClient', () => {
  test.each(['close', 'timeout'])('legacy media readiness abort-settles after signalling success (%s)', async reason => {
    jest.useFakeTimers()
    const globals = setupGlobals()
    const restoreGc = setupLegacyGc()
    const video = fakeVideo()
    const listener = jest.spyOn(video, 'addEventListener')
    const restoreSession = setupRealSession(false, video)
    const old = createDH2DSession({} as HTMLElement)
    let replacement: ReturnType<typeof createDH2DSession> | undefined
    try {
      await jest.advanceTimersByTimeAsync(0)
      FakeWebSocket.instances[0].receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'old' }))
      await jest.advanceTimersByTimeAsync(0)
      expect(FakeRTCPeerConnection.instances[0].remoteDescription).toBeDefined()
      if (reason === 'close') {
        const closing = old.close()
        replacement = createDH2DSession({} as HTMLElement)
        await jest.advanceTimersByTimeAsync(3000)
        await closing
        await jest.advanceTimersByTimeAsync(1000)
        expect(globalDH2DSessions.value).toEqual([replacement])
      } else {
        await jest.advanceTimersByTimeAsync(60000)
        expect(FakeRTCPeerConnection.instances[0].closed).toBe(true)
        await jest.advanceTimersByTimeAsync(2000)
        expect(FakeWebSocket.instances).toHaveLength(2)
      }
    } finally {
      const closing = old.close()
      // Release the original implementation's stranded video fixture on RED.
      for (const call of listener.mock.calls as any[]) if (call[0] === 'canplay') call[1]()
      await jest.advanceTimersByTimeAsync(3000)
      await closing
      const replacing = replacement?.close()
      await jest.advanceTimersByTimeAsync(3000)
      await replacing
      restoreSession(); restoreGc(); globals.restore(); jest.useRealTimers()
    }
  })

  test.each(['acquire', 'context'])('voice input retirement holds real shared slot while %s is pending', async phase => {
    jest.useFakeTimers()
    const globals = setupGlobals()
    const video = fakeVideo()
    const restoreSession = setupRealSession(true, video, true)
    const acquire = deferred<any>()
    const closeContext = deferred<void>()
    const stream = new FakeMicrophoneStream()
    globals.setGetUserMedia(jest.fn(() => phase === 'acquire' ? acquire.promise : Promise.resolve(stream)))
    const old = createDH2DSession({} as HTMLElement)
    let replacement: ReturnType<typeof createDH2DSession> | undefined
    try {
      const { ws } = await readyRealSession(video)
      expect(old.status).toBe('connected')
      ws.receive(JSON.stringify({ type: 'audio.input.prepare', session_id: 'voice-1', state_epoch: 'e', source_revision: 1 }))
      await jest.advanceTimersByTimeAsync(0)
      if (phase === 'context') FakeMicrophoneAudioContext.instances[0].close = () => closeContext.promise
      const closing = old.close()
      replacement = createDH2DSession({} as HTMLElement)
      await jest.advanceTimersByTimeAsync(3000)
      await closing
      await jest.advanceTimersByTimeAsync(1000)
      expect(globalDH2DSessions.value).toEqual([old])
      expect(FakeWebSocket.instances).toHaveLength(1)
      acquire.resolve(stream)
      closeContext.resolve()
      await jest.advanceTimersByTimeAsync(1000)
      expect(stream.audioTracks[0].stop).toHaveBeenCalledTimes(1)
      expect(globalDH2DSessions.value).toEqual([replacement])
      expect(FakeWebSocket.instances).toHaveLength(2)
    } finally {
      acquire.resolve(stream); closeContext.resolve()
      await jest.advanceTimersByTimeAsync(0)
      await old.close()
      await replacement?.close()
      restoreSession(); globals.restore(); jest.useRealTimers()
    }
  })

  test.each(['acquire', 'context'])('failed voice attempt joins input %s retirement without retrying', async phase => {
    jest.useFakeTimers()
    const globals = setupGlobals()
    const acquire = deferred<any>()
    const closeContext = deferred<void>()
    const stream = new FakeMicrophoneStream()
    globals.setGetUserMedia(jest.fn(() => phase === 'acquire' ? acquire.promise : Promise.resolve(stream)))
    const scope = abortable()
    let settled = false
    const result = connectVoiceClient(logger, { video: fakeVideo() } as any, createConfig({ audioInput: true }), scope)
      .catch(error => error).then(value => { settled = true; return value })
    try {
      const ws = FakeWebSocket.instances[0]
      ws.open()
      ws.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'failed' }))
      ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 3 }))
      await jest.advanceTimersByTimeAsync(0)
      ws.receive(JSON.stringify({ type: 'audio.input.prepare', session_id: 'voice-1', state_epoch: 'e', source_revision: 1 }))
      await jest.advanceTimersByTimeAsync(0)
      if (phase === 'context') FakeMicrophoneAudioContext.instances[0].close = () => closeContext.promise
      scope.abort()
      await jest.advanceTimersByTimeAsync(0)
      expect(settled).toBe(false)
      expect(ws.closed).toBe(true)
      acquire.resolve(stream); closeContext.resolve()
      expect(await result).toEqual(new Error('connection aborted'))
      expect(stream.audioTracks[0].stop).toHaveBeenCalledTimes(1)
      await jest.advanceTimersByTimeAsync(2000)
      expect(FakeWebSocket.instances).toHaveLength(1)
    } finally {
      scope.abort(); acquire.resolve(stream); closeContext.resolve()
      await result
      globals.restore(); jest.useRealTimers()
    }
  })

  test('direct voice disposal fences synchronously and returns one input retirement promise', async () => {
    const globals = setupGlobals()
    const acquire = deferred<any>()
    const stream = new FakeMicrophoneStream()
    globals.setGetUserMedia(jest.fn(() => acquire.promise))
    const video = fakeVideo()
    const { connection, ws } = await connectReady(createConfig({ audioInput: true }), video)
    let retirement: void | Promise<void>
    try {
      ws.receive(JSON.stringify({ type: 'audio.input.prepare', session_id: 'voice-1', state_epoch: 'e', source_revision: 1 }))
      retirement = connection.dispose()
      expect(retirement).toBeInstanceOf(Promise)
      expect(connection.dispose()).toBe(retirement)
      expect(ws.onmessage).toBeNull()
      expect(video.srcObject).toBeNull()
      const replacement = { id: 'replacement' }
      video.srcObject = replacement as any
      acquire.resolve(stream)
      await retirement
      expect(connection.dispose()).toBe(retirement)
      expect(video.srcObject).toBe(replacement)
      expect(stream.audioTracks[0].stop).toHaveBeenCalledTimes(1)
    } finally {
      acquire.resolve(stream)
      await connection.dispose()
      globals.restore()
    }
  })

  test.each([false, true])('successful legacy close retires owned resources, preserving caller streams (external=%s)', async external => {
    jest.useFakeTimers()
    const globals = setupGlobals()
    const restoreGc = setupLegacyGc()
    const stream = new FakeMicrophoneStream()
    globals.setGetUserMedia(jest.fn(async () => stream))
    const video = fakeVideo()
    const restoreSession = setupRealSession(false, video, external ? stream : true)
    const disconnect = hooks.dh2d.disconnect
    let retired: any
    hooks.dh2d.disconnect = async (...args) => { retired = args[1]; await disconnect(...args) }
    const session = createDH2DSession({} as HTMLElement)
    try {
      const { ws, pc } = await readyRealSession(video)
      expect(session.status).toBe('connected')
      const closing = session.close()
      await jest.advanceTimersByTimeAsync(0)
      await closing
      expect(stream.audioTracks[0].stop).toHaveBeenCalledTimes(external ? 0 : 1)
      expect(ws.onmessage).toBeNull()
      expect(video.srcObject).toBeNull()
      expect(globalDH2DSessions.value).toEqual([])
      expect(pc.closed).toBe(true)
      const retirement = retired.dispose()
      expect(retired.dispose()).toBe(retirement)
      await retirement
      const replacement = { id: 'replacement' }
      video.srcObject = replacement as any
      pc.dispatch('track', { track: { kind: 'audio' }, streams: [{ id: 'stale' }] })
      video.dispatch('canplay')
      expect(video.srcObject).toBe(replacement)
      await session.close()
      expect(stream.audioTracks[0].stop).toHaveBeenCalledTimes(external ? 0 : 1)
    } finally {
      const closing = session.close()
      await jest.advanceTimersByTimeAsync(3000)
      await closing
      restoreSession(); restoreGc(); globals.restore(); jest.useRealTimers()
    }
  })

  test.each(['voice', 'legacy', 'legacy-audio'])('real offer retirement holds the shared session slot (%s)', async mode => {
    const voice = mode === 'voice'
    const audio = mode === 'legacy-audio'
    jest.useFakeTimers()
    const globals = setupGlobals()
    const originalHooks = { ...hooks.dh2d }
    const response = deferred<any>()
    const entered = deferred<void>()
    let offerSignal: AbortSignal | undefined
    let offerCount = 0
    globalThis.fetch = jest.fn(async (url: any, init?: any) => {
      if (String(url).includes('/offer')) {
        offerSignal = init?.signal
        offerCount++
        if (offerCount === (audio ? 2 : 1)) entered.resolve()
        return response.promise
      }
      return { ok: true, json: async () => ({ logged_in: true }) }
    }) as any
    hooks.dh2d.defaultConfig = () => ({ ...createConfig(), audioInput: audio, voiceClient: voice ? createConfig().voiceClient : undefined })
    hooks.dh2d.getOrCreatePlayer = () => ({ video: fakeVideo() } as any)
    globalDH2DSessions.value = []
    const old = createDH2DSession({} as HTMLElement)
    let replacement: ReturnType<typeof createDH2DSession> | undefined
    try {
      await jest.advanceTimersByTimeAsync(0)
      const ws = FakeWebSocket.instances[0]
      ws.open()
      ws.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'old' }))
      await entered.promise
      const pc = FakeRTCPeerConnection.instances[0]
      const closing = old.close()
      replacement = createDH2DSession({} as HTMLElement)
      await jest.advanceTimersByTimeAsync(3000)
      await closing
      await jest.advanceTimersByTimeAsync(1000)
      expect(globalDH2DSessions.value).toEqual([old])
      expect(FakeWebSocket.instances).toHaveLength(1)
      expect(offerSignal?.aborted).toBe(true)
      if (audio) expect(FakeMicrophoneStream.instances[0].audioTracks[0].stop).toHaveBeenCalledTimes(1)
      response.resolve({ json: async () => ({ type: 'answer', sdp: 'stale' }) })
      await jest.advanceTimersByTimeAsync(1000)
      expect(pc.remoteDescription).toBeUndefined()
      expect(FakeRTCPeerConnection.instances.every(peer => peer.remoteDescription === undefined)).toBe(true)
      expect(globalDH2DSessions.value).toEqual([replacement])
      expect(FakeWebSocket.instances).toHaveLength(2)
    } finally {
      response.resolve({ json: async () => ({ type: 'answer', sdp: 'stale' }) })
      await jest.advanceTimersByTimeAsync(0)
      await old.close()
      await replacement?.close()
      Object.assign(hooks.dh2d, originalHooks)
      globalDH2DSessions.value = []
      globals.restore()
      jest.useRealTimers()
    }
  })

  test('legacy cancellation joins pending audio setup and retires its newly acquired microphone', async () => {
    jest.useFakeTimers()
    const globals = setupGlobals()
    const microphone = deferred<any>()
    const entered = deferred<void>()
    globals.setGetUserMedia(jest.fn(() => { entered.resolve(); return microphone.promise }))
    const scope = abortable()
    let settled = false
    const result = connectLegacy(logger, { video: fakeVideo() } as any, createConfig({ audioInput: true }), scope)
      .catch(error => error).then(value => { settled = true; return value })
    const stream = new FakeMicrophoneStream()
    try {
      FakeWebSocket.instances[0].receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'old' }))
      await entered.promise
      scope.abort()
      await jest.advanceTimersByTimeAsync(0)
      expect(settled).toBe(false)
      microphone.resolve(stream)
      expect(await result).toEqual(new Error('connection aborted'))
      expect(stream.audioTracks[0].stop).toHaveBeenCalledTimes(1)
      expect(FakeRTCPeerConnection.instances[1].remoteDescription).toBeUndefined()
      expect(fetchCalls.some(call => call.url.endsWith('/offer/audio'))).toBe(false)
    } finally {
      scope.abort()
      microphone.resolve(stream)
      await result
      globals.restore()
      jest.useRealTimers()
    }
  })

  test('the existing connect timeout cancels but joins non-cooperative offer work before retry', async () => {
    jest.useFakeTimers()
    const globals = setupGlobals()
    const response = deferred<any>()
    const entered = deferred<void>()
    globalThis.fetch = jest.fn(async () => { entered.resolve(); return response.promise }) as any
    const scope = abortable()
    let settled = false
    const result = connectVoiceClient(logger, { video: fakeVideo() } as any, createConfig({ connectTimeout: 60000 }), scope)
      .catch(error => error).then(value => { settled = true; return value })
    try {
      const ws = FakeWebSocket.instances[0]
      ws.open()
      ws.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'old' }))
      await entered.promise
      await jest.advanceTimersByTimeAsync(60000)
      expect(FakeRTCPeerConnection.instances[0].closed).toBe(true)
      scope.abort()
      await jest.advanceTimersByTimeAsync(2000)
      expect(settled).toBe(false)
      expect(FakeWebSocket.instances).toHaveLength(1)
      response.resolve({ json: async () => ({ type: 'answer' }) })
      expect(await result).toEqual(new Error('connection aborted'))
      expect(FakeRTCPeerConnection.instances[0].remoteDescription).toBeUndefined()
    } finally {
      scope.abort()
      response.resolve({ json: async () => ({}) })
      await result
      globals.restore()
      jest.useRealTimers()
    }
  })

  test('readiness still requires ownership after a deferred offer completes', async () => {
    const globals = setupGlobals()
    const response = deferred<any>()
    const entered = deferred<void>()
    globalThis.fetch = jest.fn(async () => { entered.resolve(); return response.promise }) as any
    const scope = abortable()
    const video = fakeVideo()
    const result = connectVoiceClient(logger, { video } as any, createConfig(), scope).catch(error => error)
    try {
      const ws = FakeWebSocket.instances[0]
      ws.open()
      ws.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'old' }))
      ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 3 }))
      await entered.promise
      const pc = FakeRTCPeerConnection.instances[0]
      const stream = { id: 'old' }
      pc.dispatch('track', { track: { kind: 'video' }, streams: [stream] })
      pc.dispatch('track', { track: { kind: 'audio' }, streams: [stream] })
      video.dispatch('canplay')
      const replacement = { id: 'replacement' }
      video.srcObject = replacement as any
      response.resolve({ json: async () => ({ type: 'answer', sdp: 'answer' }) })
      expect(await result).toEqual(new Error('connection aborted'))
      expect(video.srcObject).toBe(replacement)
      expect(pc.closed).toBe(true)
    } finally {
      scope.abort()
      response.resolve({ json: async () => ({}) })
      await result
      globals.restore()
    }
  })

  test('pre-aborted entry allocates no transports', async () => {
    const globals = setupGlobals()
    const scope = abortable()
    scope.abort()
    try {
      await expect(connectVoiceClient(logger, { video: fakeVideo() } as any, createConfig(), scope))
        .rejects.toThrow('connection aborted')
      expect(FakeWebSocket.instances).toHaveLength(0)
      expect(FakeRTCPeerConnection.instances).toHaveLength(0)
    } finally { globals.restore() }
  })

  test('an attempt without tracks leaves the existing stream and cover untouched', async () => {
    jest.useFakeTimers()
    const globals = setupGlobals()
    const scope = abortable()
    const video = fakeVideo()
    const stream = { id: 'existing' }
    video.srcObject = stream as any
    const cover = fakeCover()
    cover.style.opacity = '1'
    const result = connectVoiceClient(logger, { video, cover } as any, createConfig(), scope).catch(error => error)
    try {
      FakeWebSocket.instances[0].onclose?.()
      await jest.advanceTimersByTimeAsync(0)
      expect(video.srcObject).toBe(stream)
      scope.abort()
      expect(await result).toEqual(new Error('connection aborted'))
      expect(video.srcObject).toBe(stream)
      expect(cover.style.opacity).toBe('1')
      expect(cover.drawImage).not.toHaveBeenCalled()
    } finally { scope.abort(); await result; globals.restore(); jest.useRealTimers() }
  })

  test('aborting a pending owner preserves the replacement stream and cover', async () => {
    const globals = setupGlobals()
    const scope = abortable()
    const video = fakeVideo()
    const cover = fakeCover()
    const result = connectVoiceClient(logger, { video, cover } as any, createConfig(), scope).catch(error => error)
    try {
      const pc = FakeRTCPeerConnection.instances[0]
      const stream = { id: 'old' }
      pc.dispatch('track', { track: { kind: 'video' }, streams: [stream] })
      pc.dispatch('track', { track: { kind: 'audio' }, streams: [stream] })
      video.dispatch('canplay')
      const replacement = { id: 'new' }
      video.srcObject = replacement as any
      scope.abort()
      expect(await result).toEqual(new Error('connection aborted'))
      expect(video.srcObject).toBe(replacement)
      expect(cover.drawImage).not.toHaveBeenCalled()
      expect(pc.closed).toBe(true)
      expect(FakeWebSocket.instances[0].closed).toBe(true)
    } finally { scope.abort(); await result; globals.restore() }
  })

  test.each(['abort', 'dispose', 'disconnect'])('stale %s cannot detach or cover replacement media', async action => {
    const globals = setupGlobals()
    const video = fakeVideo()
    const cover = fakeCover()
    try {
      const old = await connectReady(createConfig(), video, 'old', cover)
      const replacement = await connectReady(createConfig(), video, 'new', cover)
      const stream = video.srcObject
      cover.drawImage.mockClear()
      if (action === 'abort') old.scope.abort()
      if (action === 'dispose') old.connection.dispose()
      if (action === 'disconnect') await disconnectVoiceClient(logger, old.connection, { video, cover } as any, abortable())
      old.pc.dispatch('track', { track: { kind: 'audio' }, streams: [{ id: 'stale' }] })
      expect(video.srcObject).toBe(stream)
      expect(cover.drawImage).not.toHaveBeenCalled()
      expect(cover.style.opacity).toBe('0')
      replacement.connection.dispose()
    } finally { globals.restore() }
  })

  test('foreign canplay cannot complete an attempt before its own tracks', async () => {
    jest.useFakeTimers()
    const globals = setupGlobals()
    const scope = abortable()
    const video = fakeVideo()
    let ready = false
    const result = connectVoiceClient(logger, { video } as any, createConfig(), scope)
      .then(() => { ready = true }, () => {})
    try {
      const ws = FakeWebSocket.instances[0]
      ws.open()
      ws.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'old' }))
      ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 3 }))
      video.srcObject = { id: 'foreign' } as any
      video.dispatch('canplay')
      await jest.advanceTimersByTimeAsync(0)
      expect(ready).toBe(false)
    } finally { scope.abort(); await result; globals.restore(); jest.useRealTimers() }
  })

  test('a delayed cover callback cannot reveal replacement media or announce old readiness', async () => {
    jest.useFakeTimers()
    const globals = setupGlobals()
    const scope = abortable()
    const video = fakeVideo()
    const cover = fakeCover()
    cover.style.opacity = '1'
    let ready = false
    const result = connectVoiceClient(logger, { video, cover } as any, createConfig(), scope)
      .then(() => { ready = true }, () => {})
    try {
      const ws = FakeWebSocket.instances[0]
      ws.open()
      ws.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'old' }))
      ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 3 }))
      const pc = FakeRTCPeerConnection.instances[0]
      const stream = { id: 'old' }
      pc.dispatch('track', { track: { kind: 'video' }, streams: [stream] })
      pc.dispatch('track', { track: { kind: 'audio' }, streams: [stream] })
      video.dispatch('canplay')
      const replacement = { id: 'replacement' }
      video.srcObject = replacement as any
      pc.dispatch('track', { track: { kind: 'audio' }, streams: [stream] })
      await jest.advanceTimersByTimeAsync(500)
      expect(video.srcObject).toBe(replacement)
      expect(cover.style.opacity).toBe('1')
      expect(ready).toBe(false)
    } finally { scope.abort(); await result; globals.restore(); jest.useRealTimers() }
  })

  test('asset replacement during retry backoff creates only the ready replacement transport', async () => {
    jest.useFakeTimers()
    const globals = setupGlobals()
    const scope = abortable()
    const video = fakeVideo()
    const old = connectVoiceClient(logger, { video } as any, createConfig({ videoId: 'old' }), scope).catch(error => error)
    let replacement: Awaited<ReturnType<typeof connectReady>> | undefined
    try {
      FakeWebSocket.instances[0].onclose?.()
      await jest.advanceTimersByTimeAsync(0)
      scope.abort()
      expect(await old).toEqual(new Error('connection aborted'))
      replacement = await connectReady(createConfig({ videoId: 'replacement' }), video)
      const stream = video.srcObject
      await jest.advanceTimersByTimeAsync(2000)
      expect(FakeWebSocket.instances).toHaveLength(2)
      expect(FakeRTCPeerConnection.instances).toHaveLength(2)
      expect(replacement.ws.url).toContain('video_id=replacement')
      expect(video.srcObject).toBe(stream)
      expect(replacement.ws.closed).toBe(false)
    } finally {
      scope.abort()
      replacement?.connection.dispose()
      await old
      globals.restore()
      jest.useRealTimers()
    }
  })

  test.each([false, true])('cancels retry backoff terminally (failure race=%s)', async race => {
    jest.useFakeTimers()
    const globals = setupGlobals()
    const scope = abortable()
    let failure: unknown
    const result = connectVoiceClient(logger, { video: fakeVideo() } as any, createConfig(), scope)
      .catch(error => { failure = error })
    try {
      FakeWebSocket.instances[0].onclose?.()
      if (!race) await jest.advanceTimersByTimeAsync(0)
      scope.abort()
      await jest.advanceTimersByTimeAsync(0)
      expect(failure).toEqual(new Error('connection aborted'))
      await jest.advanceTimersByTimeAsync(2000)
      expect(FakeWebSocket.instances).toHaveLength(1)
      expect(FakeRTCPeerConnection.instances).toHaveLength(1)
    } finally {
      scope.abort()
      await jest.advanceTimersByTimeAsync(2000)
      await result
      globals.restore()
      jest.useRealTimers()
    }
  })

  test.each(['.', '..'])('rejects dot-only session identity %s in URL construction', sessionId => {
    expect(() => voiceClientWebSocketUrl('ws://client/ws', 'actor', sessionId))
      .toThrow('voice client sessionId must not be "." or ".."')
  })

  test.each(['.', '..'])('rejects dot-only session identity %s before connecting or retrying', async sessionId => {
    const globals = setupGlobals()
    const scope = abortable()
    let failure: unknown
    const result = connectVoiceClient(logger, { video: fakeVideo() } as any,
      createConfig({ voiceClient: { sessionId } }), scope).catch(error => { failure = error })
    try {
      await flushMicrotasks()
      expect(FakeWebSocket.instances).toHaveLength(0)
      expect(FakeRTCPeerConnection.instances).toHaveLength(0)
      expect(failure).toEqual(new Error('voice client sessionId must not be "." or ".."'))
    } finally {
      scope.abort()
      await result
      globals.restore()
    }
  })

  test.each(['.hidden', '..suffix', 'suffix..', '%2E'])('preserves other session identity %s', sessionId => {
    expect(new URL(voiceClientWebSocketUrl('ws://client/ws', 'actor', sessionId)).pathname)
      .toBe(`/ws/${encodeURIComponent(sessionId)}`)
  })

  test('encodes session identity while preserving endpoint prefix and query', () => {
    expect(voiceClientWebSocketUrl('https://client/prefix/ws?trace=a%2Fb', 'actor /雪', 'session /雪'))
      .toBe('wss://client/prefix/ws/session%20%2F%E9%9B%AA?trace=a%2Fb&mode=avatar&video_id=actor+%2F%E9%9B%AA')
  })

  test('opens the client voice websocket with mode=avatar and video_id', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { ws } = await connectReady(createConfig(), video)
      expect(ws.url).toBe('ws://client:8300/ws/voice-1?mode=avatar&video_id=xiaomai&service_snapshot=v1')
    } finally {
      globals.restore()
    }
  })

  test('uses the known main identity for the default URL and session handshake', async () => {
    const globals = setupGlobals()
    try {
      const { ws } = await connectReady(createConfig({
        voiceClient: { interaction_endpoint: 'ws://client:8300', sessionId: '' },
      }), fakeVideo())
      const start = JSON.parse(ws.sent[0])
      expect(start.session_id).toBe('avatar-channel-session')
      expect(new URL(ws.url).pathname).toBe(`/ws/${encodeURIComponent(start.session_id)}`)
    } finally {
      globals.restore()
    }
  })

  test('accepts a full client websocket URL with its own path', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { ws } = await connectReady(createConfig({ voiceClient: { interaction_endpoint: 'ws://client:8300/voice', sessionId: 'voice-1' } }), video)
      expect(ws.url).toBe('ws://client:8300/voice/voice-1?mode=avatar&video_id=xiaomai&service_snapshot=v1')
    } finally {
      globals.restore()
    }
  })

  test('waits for the websocket OPEN before sending the session handshake', async () => {
    const globals = setupGlobals()
    const scope = abortable()
    try {
      const video = fakeVideo()
      const connecting = withChild(scope, child => connectVoiceClient(logger, { video }, createConfig(), child))
      await flushMicrotasks()
      const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]
      expect(ws.readyState).toBe(FakeWebSocket.CONNECTING)
      // A premature send throws on the native websocket, so nothing may be
      // sent before OPEN; a premature send also leaves no sent frames.
      expect(ws.sent).toEqual([])
      ws.open()
      await flushMicrotasks()
      expect(ws.prematureSends).toEqual([])
      expect(ws.sent.map((d: string) => JSON.parse(d))).toEqual([
        { type: 'session.start', session_id: 'voice-1', protocol_version: 3 },
      ])
      ws.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'canonical-avatar' }))
      ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 3 }))
      await flushMicrotasks()
      const pc = FakeRTCPeerConnection.instances[FakeRTCPeerConnection.instances.length - 1]
      pc.dispatch('track', { track: { kind: 'video' }, streams: [{ id: 's' }] })
      pc.dispatch('track', { track: { kind: 'audio' }, streams: [{ id: 's' }] })
      video.dispatch('canplay')
      const connection = await connecting
      await disconnectVoiceClient(logger, connection, { video }, abortable())
    } finally {
      scope.abort()
      globals.restore()
    }
  })

  test('freezes the last video frame over the black video node while reconnecting', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const cover = fakeCover()
      const { connection } = await connectReady(createConfig(), video, 'canonical-avatar', cover)
      // A live connection shows the video, so the cover stays hidden.
      expect(cover.style.opacity).toBe('0')
      expect(cover.drawImage).not.toHaveBeenCalled()
      // `sessions.ts` calls disconnectVoiceClient on failure before retrying;
      // the last frame must be frozen over the video node at that point. The
      // source is cleared afterwards, so the cover cannot be drawn later.
      await disconnectVoiceClient(logger, connection, { video, cover } as any, abortable())
      expect(cover.drawImage).toHaveBeenCalled()
      expect(cover.width).toBe(1280)
      expect(cover.height).toBe(720)
      expect(cover.style.opacity).toBe('1')
      expect(video.srcObject).toBeNull()
    } finally {
      globals.restore()
    }
  })

  test('rejects malformed setup frames instead of leaving connection setup pending', async () => {
    jest.useFakeTimers()
    const globals = setupGlobals()
    const scope = abortable()
    try {
      const video = fakeVideo()
      const connecting = withChild(scope, child => connectVoiceClient(logger, { video }, createConfig(), child))
      await flushMicrotasks()
      const first = FakeWebSocket.instances[0]
      first.open()
      await flushMicrotasks()
      first.receive('{not-json')
      await jest.advanceTimersByTimeAsync(0)
      await jest.advanceTimersByTimeAsync(2000)
      expect(FakeWebSocket.instances.length).toBe(2)
      scope.abort()
      await expect(connecting).rejects.toThrow('connection aborted')
    } finally {
      jest.useRealTimers()
      scope.abort()
      globals.restore()
    }
  })

  test('rejects a session-ready frame without an id instead of retrying offer setup', async () => {
    jest.useFakeTimers()
    const globals = setupGlobals()
    const scope = abortable()
    try {
      const video = fakeVideo()
      const connecting = withChild(scope, child => connectVoiceClient(logger, { video }, createConfig(), child))
      await flushMicrotasks()
      const first = FakeWebSocket.instances[0]
      first.open()
      await flushMicrotasks()
      first.receive(JSON.stringify({ type: 'dh_2d_session_ready' }))
      await jest.advanceTimersByTimeAsync(0)
      await jest.advanceTimersByTimeAsync(2000)
      expect(FakeRTCPeerConnection.instances[0].transceivers).toEqual([])
      expect(FakeWebSocket.instances.length).toBe(2)
      scope.abort()
      await expect(connecting).rejects.toThrow('connection aborted')
    } finally {
      jest.useRealTimers()
      scope.abort()
      globals.restore()
    }
  })

  test('rejects an unexpected typed setup frame instead of leaving setup pending', async () => {
    jest.useFakeTimers()
    const globals = setupGlobals()
    const scope = abortable()
    try {
      const video = fakeVideo()
      const connecting = withChild(scope, child => connectVoiceClient(logger, { video }, createConfig(), child))
      await flushMicrotasks()
      const first = FakeWebSocket.instances[0]
      first.open()
      await flushMicrotasks()
      first.receive(JSON.stringify({ type: 'text.output.delta', text: 'too early' }))
      await jest.advanceTimersByTimeAsync(0)
      await jest.advanceTimersByTimeAsync(2000)
      expect(FakeWebSocket.instances.length).toBe(2)
      scope.abort()
      await expect(connecting).rejects.toThrow('connection aborted')
    } finally {
      jest.useRealTimers()
      scope.abort()
      globals.restore()
    }
  })

  test('rejects a binary setup frame instead of treating it as audio forever', async () => {
    jest.useFakeTimers()
    const globals = setupGlobals()
    const scope = abortable()
    try {
      const video = fakeVideo()
      const connecting = withChild(scope, child => connectVoiceClient(logger, { video }, createConfig(), child))
      await flushMicrotasks()
      const first = FakeWebSocket.instances[0]
      first.open()
      await flushMicrotasks()
      first.receive(new ArrayBuffer(4))
      await jest.advanceTimersByTimeAsync(0)
      await jest.advanceTimersByTimeAsync(2000)
      expect(FakeWebSocket.instances.length).toBe(2)
      scope.abort()
      await expect(connecting).rejects.toThrow('connection aborted')
    } finally {
      jest.useRealTimers()
      scope.abort()
      globals.restore()
    }
  })

  test('encodes the canonical session id as one offer-path segment', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      await connectReady(createConfig(), video, 'avatar/with?unsafe#fragment')
      expect(fetchCalls.map(_ => _.url)).toEqual([
        'http://dh2d-voice:32107/api/v1/session/avatar%2Fwith%3Funsafe%23fragment/offer',
      ])
    } finally {
      globals.restore()
    }
  })

  test('sends session.start with protocol version 3 and never opens a DH2D command websocket', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { ws } = await connectReady(createConfig(), video)
      expect(JSON.parse(ws.sent[0])).toEqual({
        type: 'session.start', session_id: 'voice-1', protocol_version: 3,
      })
      expect(FakeWebSocket.instances.map(_ => _.url)).toEqual([
        'ws://client:8300/ws/voice-1?mode=avatar&video_id=xiaomai&service_snapshot=v1',
      ])
    } finally {
      globals.restore()
    }
  })

  test('preserves the configured connectTimeout so a stalled attempt cannot hang', async () => {
    jest.useFakeTimers()
    const globals = setupGlobals()
    const scope = abortable()
    try {
      const video = fakeVideo()
      const config = createConfig({ connectTimeout: 50 })
      const connecting = withChild(scope, child => connectVoiceClient(logger, { video }, config, child))
      await flushMicrotasks()
      const first = FakeWebSocket.instances[0]
      first.open()
      await flushMicrotasks()
      // The socket is open but dh_2d_session_ready never arrives: the
      // attempt must fail on the configured timeout instead of hanging.
      jest.advanceTimersByTime(51)
      await flushMicrotasks()
      // The failure follows the standard retry backoff with a second attempt.
      jest.advanceTimersByTime(2000)
      await flushMicrotasks()
      expect(FakeWebSocket.instances.length).toBe(2)
      scope.abort()
      await expect(connecting).rejects.toThrow('connection aborted')
    } finally {
      jest.useRealTimers()
      scope.abort()
      globals.restore()
    }
  })

  test('microphone preparation failure reports a source error without losing playback connection', async () => {
    const globals = setupGlobals()
    globals.setGetUserMedia(jest.fn().mockRejectedValue(new Error('private microphone failure')))
    try {
      const { ws, connection } = await connectReady(createConfig({ audioInput: true }), fakeVideo())
      ws.receive(JSON.stringify({ type: 'audio.input.prepare', session_id: 'voice-1', state_epoch: 'e', source_revision: 1 }))
      await flushMicrotasks()
      expect(JSON.parse(ws.sent[ws.sent.length - 1])).toEqual({
        type: 'audio.input.error', session_id: 'voice-1', state_epoch: 'e', source_revision: 1, code: 'initialization_failed',
      })
      expect(connection.sessionId).toBe('canonical-avatar')
      expect(FakeWebSocket.instances).toHaveLength(1)
    } finally { globals.restore() }
  })

  test('exchanges the offer directly with the canonical DH2D session', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { connection, pc } = await connectReady(createConfig(), video)
      expect(connection.sessionId).toBe('canonical-avatar')
      expect(pc.transceivers).toEqual([
        { kind: 'video', direction: 'recvonly' },
        { kind: 'audio', direction: 'recvonly' },
      ])
      expect(fetchCalls).toEqual([{
        url: 'http://dh2d-voice:32107/api/v1/session/canonical-avatar/offer',
        init: expect.objectContaining({ method: 'POST' }),
      }])
      expect(pc.remoteDescription).toEqual({ type: 'answer', sdp: 'answer-sdp' })
      expect(video.srcObject).toEqual({ id: 's' })
    } finally {
      globals.restore()
    }
  })

  test('exchanges the offer through the configured voiceClient dh2d_endpoint, never the root endpoint', async () => {
    const globals = setupGlobals()
    try {
      setConfig({ endpoint: 'http://legacy-root:32101' })
      const video = fakeVideo()
      const config = createConfig({
        voiceClient: { interaction_endpoint: 'ws://client:8300', dh2d_endpoint: 'http://192.168.10.23:32107', sessionId: 'voice-1' },
      })
      await connectReady(config, video)
      expect(fetchCalls.map(_ => _.url)).toEqual([
        'http://192.168.10.23:32107/api/v1/session/canonical-avatar/offer',
      ])
    } finally {
      setConfig({ endpoint: 'http://localhost:32101' })
      globals.restore()
    }
  })

  test('an interaction_endpoint-only voiceClient config resolves the offer through the legacy root endpoint', async () => {
    const globals = setupGlobals()
    try {
      setConfig({ endpoint: 'http://legacy-root:32101' })
      const video = fakeVideo()
      // Runtime compatibility: a partial config that predates the separate
      // dh2d_endpoint field carries only the interaction websocket endpoint.
      const config = createConfig()
      delete config.voiceClient.dh2d_endpoint
      await connectReady(config, video)
      expect(fetchCalls.map(_ => _.url)).toEqual([
        'http://legacy-root:32101/api/v1/session/canonical-avatar/offer',
      ])
    } finally {
      setConfig({ endpoint: 'http://localhost:32101' })
      globals.restore()
    }
  })

  test('clear input preserves the preceding text acknowledgment through the connection', async () => {
    const globals = setupGlobals()
    try {
      const { connection, ws } = await connectReady(createConfig(), fakeVideo())
      const messages: any[] = []
      connection.on('message', message => messages.push(message))
      await sendVoiceClientMessage(ws as any, connection.voice, { type: 'input', text: 'before' })
      const before = JSON.parse(ws.sent[ws.sent.length - 1] as string)
      await sendVoiceClientMessage(ws as any, connection.voice, { type: 'input', text: ' /clear ' })
      ws.receive(JSON.stringify({ type: 'text.accepted', session_id: connection.voice.sessionId,
        request_id: before.request_id, turn_id: 'A1' }))
      expect(messages).toEqual([
        { type: 'message_record', message: { role: 'user', content: 'before' } },
      ])
    } finally {
      globals.restore()
    }
  })

  test('sends clear in submission order without cancellation and forwards correlated results', async () => {
    const globals = setupGlobals()
    try {
      const { connection, ws } = await connectReady(createConfig(), fakeVideo())
      const messages: any[] = []
      connection.on('message', message => messages.push(message))
      const before = ws.sent.length
      await sendVoiceClientMessage(ws as any, connection.voice, { type: 'input', text: 'before' })
      await sendVoiceClientMessage(ws as any, connection.voice, { type: 'input', text: '/clear' })
      await sendVoiceClientMessage(ws as any, connection.voice, { type: 'input', text: 'after' })
      const frames = ws.sent.slice(before).map((data: string) => JSON.parse(data))
      expect(frames).toEqual([
        { type: 'text.input', session_id: connection.voice.sessionId, request_id: expect.any(String), text: 'before' },
        { type: 'command', session_id: connection.voice.sessionId, request_id: expect.any(String), arguments: { command: 'clear' } },
        { type: 'text.input', session_id: connection.voice.sessionId, request_id: expect.any(String), text: 'after' },
      ])
      expect(new Set(frames.map(frame => frame.request_id)).size).toBe(3)
      const result = { type: 'command.result', session_id: connection.voice.sessionId, request_id: frames[1].request_id,
        command: 'clear', status: 'succeeded', result: { clear_committed: true } }
      const reset = { type: 'history.reset', session_id: connection.voice.sessionId, request_id: frames[1].request_id,
        history_epoch: 'after-clear', clear_committed: true }
      ws.receive(JSON.stringify(result))
      ws.receive(JSON.stringify(reset))
      expect(messages).toEqual([result, reset])
      expect(ws.sent.length).toBe(before + 3)
    } finally {
      globals.restore()
    }
  })

  test('passes frontend commands unchanged without a tool acknowledgement', async () => {
    const globals = setupGlobals()
    try {
      const { connection, ws } = await connectReady(createConfig(), fakeVideo())
      const messages: any[] = []
      connection.on('message', message => messages.push(message))
      const before = ws.sent.length
      const command = { type: 'command', name: 'restore-window', extra: { arbitrary: [1, '值'] } }
      ws.receive(JSON.stringify(command))
      expect(messages).toEqual([command])
      expect(ws.sent.length).toBe(before)
    } finally {
      globals.restore()
    }
  })

  test('adapts client events to app messages and binary frames to audio events', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { connection, ws } = await connectReady(createConfig(), video)
      const messages: any[] = []
      const audio: any[] = []
      connection.on('message', m => messages.push(m))
      connection.on('audio', a => audio.push(a))
      ws.receive(JSON.stringify({ type: 'capture.start', session_id: 'voice-1', turn_id: 't1' }))
      ws.receive(JSON.stringify({ type: 'session.snapshot', session_id: 'voice-1', state_epoch: 'e', revision: 1,
        state: { conversation: { state: 'voice', phase: 'capturing' },
          audio_input: { source: 'xunfei', status: 'capturing', source_revision: 1, capture_turn_id: 't1' } } }))
      ws.receive(JSON.stringify({ type: 'text.output.delta', session_id: 'voice-1', turn_id: 't1', text: 'hi' }))
      ws.receive(JSON.stringify({ type: 'audio.output.delta', session_id: 'voice-1', turn_id: 't1', subtitles: [{ source: 'main', text: 'spoken' }] }))
      ws.receive(new ArrayBuffer(8))
      expect(messages).toEqual([
        { type: 'status_change', status: 'listening' },
        { type: 'bot_output', text: 'hi' },
        { type: 'audio_text', text: 'spoken' },
      ])
      expect(audio).toEqual([expect.any(ArrayBuffer)])
    } finally {
      globals.restore()
    }
  })

  test('events for other voice sessions are not adapted', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { connection, ws } = await connectReady(createConfig(), video)
      const messages: any[] = []
      connection.on('message', m => messages.push(m))
      ws.receive(JSON.stringify({ type: 'text.output.delta', session_id: 'voice-2', turn_id: 't1', text: 'hi' }))
      expect(messages).toEqual([])
    } finally {
      globals.restore()
    }
  })

  test('routes a raw frontend tool call to the configured handler and sends its normal result', async () => {
    const globals = setupGlobals()
    const called = deferred<void>()
    const result = deferred<any>()
    const handler = jest.fn(async (call: any) => {
      expect(call).toEqual({
        type: 'tool.call',
        session_id: 'voice-1',
        turn_id: 'turn-1',
        call_id: 'call-1',
        name: 'bind_channel',
        arguments: { channel: 'wechat', action: 'initiate' },
      })
      called.resolve()
      return result.promise
    })
    try {
      const video = fakeVideo()
      const { ws } = await connectReady(createConfig({
        voiceClient: { frontendToolHandler: handler },
      }), video)
      ws.receive(JSON.stringify({
        type: 'tool.call',
        session_id: 'voice-1',
        turn_id: 'turn-1',
        call_id: 'call-1',
        name: 'bind_channel',
        arguments: { channel: 'wechat', action: 'initiate' },
      }))
      await called.promise
      expect(handler).toHaveBeenCalledTimes(1)
      result.resolve({ ok: true, result: { status: 'initiated' } })
      await flushMicrotasks()
      expect(ws.sent.map((data: string) => JSON.parse(data))).toContainEqual({
        type: 'tool.result',
        session_id: 'voice-1',
        turn_id: 'turn-1',
        call_id: 'call-1',
        ok: true,
        result: { status: 'initiated' },
      })
    } finally {
      globals.restore()
    }
  })

  test('sends a safe normal tool error and ignores foreign tool calls', async () => {
    const globals = setupGlobals()
    const handler = jest.fn(async () => ({
      ok: false as const,
      error: { code: 'invalid_arguments', message: 'invalid binding arguments' },
    }))
    try {
      const video = fakeVideo()
      const { ws } = await connectReady(createConfig({
        voiceClient: { frontendToolHandler: handler },
      }), video)
      ws.receive(JSON.stringify({
        type: 'tool.call',
        session_id: 'voice-2',
        turn_id: 'turn-1',
        call_id: 'foreign',
        name: 'bind_channel',
        arguments: { channel: 'wechat', action: 'initiate' },
      }))
      await flushMicrotasks()
      expect(handler).not.toHaveBeenCalled()
      ws.receive(JSON.stringify({
        type: 'tool.call',
        session_id: 'voice-1',
        turn_id: 'turn-2',
        call_id: 'call-2',
        name: 'bind_channel',
        arguments: { channel: 'feishu', action: 'initiate' },
      }))
      await flushMicrotasks()
      expect(ws.sent.map((data: string) => JSON.parse(data))).toContainEqual({
        type: 'tool.result',
        session_id: 'voice-1',
        turn_id: 'turn-2',
        call_id: 'call-2',
        ok: false,
        error: { code: 'invalid_arguments', message: 'invalid binding arguments' },
      })
    } finally {
      globals.restore()
    }
  })

  test('sanitizes custom frontend error messages before sending them', async () => {
    const globals = setupGlobals()
    const handler = jest.fn(async () => ({
      ok: false as const,
      error: { code: 'invalid_arguments', message: 'secret-token-should-not-cross-the-client-boundary' },
    }))
    try {
      const video = fakeVideo()
      const { ws } = await connectReady(createConfig({
        voiceClient: { frontendToolHandler: handler },
      }), video)
      ws.receive(JSON.stringify({
        type: 'tool.call',
        session_id: 'voice-1',
        turn_id: 'turn-7',
        call_id: 'call-7',
        name: 'some_frontend_tool',
        arguments: {},
      }))
      await flushMicrotasks()
      expect(ws.sent.map((data: string) => JSON.parse(data))).toContainEqual({
        type: 'tool.result',
        session_id: 'voice-1',
        turn_id: 'turn-7',
        call_id: 'call-7',
        ok: false,
        error: { code: 'invalid_arguments', message: 'invalid binding arguments' },
      })
      expect(ws.sent.join('')).not.toContain('secret-token-should-not-cross')
    } finally {
      globals.restore()
    }
  })

  test('does not send a result from a generic frontend handler after disposal', async () => {
    const globals = setupGlobals()
    const handlerReady = deferred<void>()
    const result = deferred<any>()
    const handler = jest.fn(async () => {
      handlerReady.resolve()
      return result.promise
    })
    try {
      const video = fakeVideo()
      const { connection, ws } = await connectReady(createConfig({
        voiceClient: { frontendToolHandler: handler },
      }), video)
      ws.receive(JSON.stringify({
        type: 'tool.call',
        session_id: 'voice-1',
        turn_id: 'turn-8',
        call_id: 'call-8',
        name: 'some_frontend_tool',
        arguments: {},
      }))
      await handlerReady.promise
      connection.dispose()
      result.resolve({ ok: true, result: { status: 'late' } })
      await flushMicrotasks()
      expect(ws.sent.map((data: string) => JSON.parse(data))).not.toContainEqual(expect.objectContaining({
        type: 'tool.result',
        call_id: 'call-8',
      }))
    } finally {
      globals.restore()
    }
  })

  test('direct connection disposal stops avatar frame observation', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { connection, ws } = await connectReady(createConfig(), video)
      globals.setSample('A0')
      globals.emitFrame()
      connection.dispose()
      globals.setSample('B0')
      globals.emitFrame()
      globals.setSample('C0')
      globals.emitFrame()
      expect(ws.sent.map((data: string) => JSON.parse(data))).not.toContainEqual(expect.objectContaining({
        type: 'playback.ended',
      }))
    } finally {
      globals.restore()
    }
  })

  test('replaces a malformed falsy frontend result with a safe correlated error', async () => {
    const globals = setupGlobals()
    const handler = jest.fn(async () => null as any)
    try {
      const video = fakeVideo()
      const { ws } = await connectReady(createConfig({
        voiceClient: { frontendToolHandler: handler },
      }), video)
      ws.receive(JSON.stringify({
        type: 'tool.call',
        session_id: 'voice-1',
        turn_id: 'turn-5',
        call_id: 'call-5',
        name: 'some_frontend_tool',
        arguments: {},
      }))
      await flushMicrotasks()
      expect(ws.sent.map((data: string) => JSON.parse(data))).toContainEqual({
        type: 'tool.result',
        session_id: 'voice-1',
        turn_id: 'turn-5',
        call_id: 'call-5',
        ok: false,
        error: { code: 'frontend_tool_failed', message: 'frontend tool failed' },
      })
    } finally {
      globals.restore()
    }
  })

  test('replaces a shape-changing serialized frontend result with a safe correlated error', async () => {
    const globals = setupGlobals()
    const handler = jest.fn(async () => ({
      ok: true as const,
      result: { toJSON: () => undefined },
    }))
    try {
      const video = fakeVideo()
      const { ws } = await connectReady(createConfig({
        voiceClient: { frontendToolHandler: handler },
      }), video)
      ws.receive(JSON.stringify({
        type: 'tool.call',
        session_id: 'voice-1',
        turn_id: 'turn-6',
        call_id: 'call-6',
        name: 'some_frontend_tool',
        arguments: {},
      }))
      await flushMicrotasks()
      expect(ws.sent.map((data: string) => JSON.parse(data))).toContainEqual({
        type: 'tool.result',
        session_id: 'voice-1',
        turn_id: 'turn-6',
        call_id: 'call-6',
        ok: false,
        error: { code: 'frontend_tool_failed', message: 'frontend tool failed' },
      })
    } finally {
      globals.restore()
    }
  })

  test('replaces an unserializable frontend result with a safe correlated error', async () => {
    const globals = setupGlobals()
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const handler = jest.fn(async () => ({ ok: true as const, result: circular }))
    try {
      const video = fakeVideo()
      const { ws } = await connectReady(createConfig({
        voiceClient: { frontendToolHandler: handler },
      }), video)
      ws.receive(JSON.stringify({
        type: 'tool.call',
        session_id: 'voice-1',
        turn_id: 'turn-4',
        call_id: 'call-4',
        name: 'some_frontend_tool',
        arguments: {},
      }))
      await flushMicrotasks()
      expect(ws.sent.map((data: string) => JSON.parse(data))).toContainEqual({
        type: 'tool.result',
        session_id: 'voice-1',
        turn_id: 'turn-4',
        call_id: 'call-4',
        ok: false,
        error: { code: 'frontend_tool_failed', message: 'frontend tool failed' },
      })
    } finally {
      globals.restore()
    }
  })

  test('configures the direct WeChat endpoint and owns its UI without consumer callbacks', async () => {
    const globals = setupGlobals()
    const container = document.createElement('div')
    const pluginFetch = jest.fn(async (url: string, init?: RequestInit) => ({
      ok: true,
      status: 200,
      json: async () => init?.method === 'POST'
        ? { operation_id: 'binding-1', state: 'initiating', revision: 1, qr_url: null, verification: null }
        : { operation_id: 'binding-1', state: 'bound', revision: 2, qr_url: null, verification: null, error: null },
    }))
    try {
      const video = fakeVideo()
      const { ws, connection } = await connectReady(createConfig({
        voiceClient: {
          wechatPluginEndpoint: 'http://plugin.local:8781',
        },
      }), video, 'canonical-avatar', undefined, container)
      ;(globalThis as any).fetch = pluginFetch
      ws.receive(JSON.stringify({
        type: 'tool.call',
        session_id: 'voice-1',
        turn_id: 'turn-3',
        call_id: 'call-3',
        name: 'bind_channel',
        arguments: { channel: 'wechat', action: 'initiate' },
      }))
      await flushMicrotasks(16)
      expect(pluginFetch).toHaveBeenCalledWith(
        'http://plugin.local:8781/bindings',
        expect.objectContaining({ method: 'POST' }),
      )
      expect(container.textContent).toContain('微信绑定成功')
      connection.dispose()
      expect(container.children).toHaveLength(0)
      expect(ws.sent.map((data: string) => JSON.parse(data))).toContainEqual({
        type: 'tool.result',
        session_id: 'voice-1',
        turn_id: 'turn-3',
        call_id: 'call-3',
        ok: true,
        result: { status: 'initiated' },
      })
    } finally {
      globals.restore()
    }
  })

  test('a typed input acknowledgement becomes talking and the ended conversation sleeps, never sleep_talking', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { connection, ws } = await connectReady(createConfig(), video)
      const messages: any[] = []
      connection.on('message', m => messages.push(m))
      await sendVoiceClientMessage(ws as any, connection.voice, { type: 'input', text: '你好' })
      const input = ws.sent.map((d: string) => JSON.parse(d)).find((m: any) => m.type === 'text.input')!
      ws.receive(JSON.stringify({ type: 'text.accepted', session_id: 'voice-1', request_id: input.request_id, turn_id: 't1' }))
      ws.receive(JSON.stringify({ type: 'session.snapshot', session_id: 'voice-1', state_epoch: 'e', revision: 1,
        state: { conversation: { state: 'text', phase: 'responding' },
          audio_input: { source: null, status: 'unavailable', source_revision: 0, capture_turn_id: null } } }))
      ws.receive(JSON.stringify({ type: 'text.output.delta', session_id: 'voice-1', turn_id: 't1', text: '答' }))
      ws.receive(JSON.stringify({ type: 'audio.output.delta', session_id: 'voice-1', turn_id: 't1', subtitles: [{ source: 'main', text: '答' }] }))
      ws.receive(JSON.stringify({ type: 'turn.end', session_id: 'voice-1', turn_id: 't1' }))
      ws.receive(JSON.stringify({ type: 'conversation.state', session_id: 'voice-1', state: 'ended' }))
      ws.receive(JSON.stringify({ type: 'session.snapshot', session_id: 'voice-1', state_epoch: 'e', revision: 2,
        state: { conversation: { state: 'ended', phase: 'idle' },
          audio_input: { source: null, status: 'unavailable', source_revision: 0, capture_turn_id: null } } }))
      expect(messages).toEqual([
        { type: 'message_record', message: { role: 'user', content: '你好' } },
        { type: 'status_change', status: 'talking' },
        { type: 'bot_output', text: '答' },
        { type: 'audio_text', text: '答' },
        { type: 'message_record', message: { role: 'assistant', content: '答' } },
        { type: 'status_change', status: 'sleeping' },
      ])
      const statuses = messages.filter(m => m.type === 'status_change').map(m => m.status)
      expect(statuses).not.toContain('sleep_talking')
    } finally {
      globals.restore()
    }
  })

  test('connects without playback decoding when requestVideoFrameCallback is unavailable', async () => {
    const globals = setupGlobals()
    const originalRequester = hooks.dh2d.createAvatarFrameRequester
    hooks.dh2d.createAvatarFrameRequester = () => null as any
    try {
      const video = fakeVideo()
      const { connection, ws } = await connectReady(createConfig(), video)
      expect(connection.sessionId).toBe('canonical-avatar')
      expect(typeof connection.stopPlayback).toBe('function')
      ws.receive(JSON.stringify({ type: 'audio.output.start', session_id: 'voice-1', turn_id: 'B2' }))
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'voice-1', turn_id: 'unknown' }))
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'foreign', turn_id: 'B2' }))
      const receipts = () => ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'playback.ended')
      expect(receipts()).toEqual([])
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'voice-1', turn_id: 'B2' }))
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'voice-1', turn_id: 'B2' }))
      expect(receipts()).toEqual([{ type: 'playback.ended', session_id: 'voice-1', turn_id: 'B2' }])
      connection.stopPlayback()
    } finally {
      hooks.dh2d.createAvatarFrameRequester = originalRequester
      globals.restore()
    }
  })

  test('a validated stripe transition sends playback.ended for the previous turn', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { ws } = await connectReady(createConfig(), video)
      globals.setSample('A0')
      globals.emitFrame()
      globals.setSample('A0')
      globals.emitFrame()
      globals.setSample(null)
      globals.emitFrame()
      globals.setSample('A1')
      globals.emitFrame()
      const playbackFrames = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'playback.ended')
      expect(playbackFrames).toEqual([
        { type: 'playback.ended', session_id: 'voice-1', turn_id: 'A0' },
      ])
    } finally {
      globals.restore()
    }
  })

  test('after outage, a fresh stripe receipts only the old complete turn; retirement is silent', async () => {
    const globals = setupGlobals()
    try {
      const { ws, scope, connection } = await connectReady(createConfig(), fakeVideo(), 'canonical-avatar', undefined, undefined, 'e')
      try {
        const receive = (value: object) => ws.receive(JSON.stringify({ session_id: 'voice-1', ...value }))
        const receipts = () => ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'playback.ended')
        const start = (turn_id: string) => receive({ type: 'audio.output.start', turn_id })
        const messages: any[] = []
        connection.on('message', frame => messages.push(frame))
        receive({ type: 'session.snapshot', state_epoch: 'e', revision: 1, state: {
          service: { status: 'ready' }, conversation: { state: 'ended', phase: 'idle' },
          audio_input: { source: null, status: 'unavailable', source_revision: 0, capture_turn_id: null },
        } })
        const sleeping = connection.sendVoice!({ type: 'sleep', text: 'old response' })
        const sent = JSON.parse(ws.sent[ws.sent.length - 1])
        receive({ type: 'text.accepted', turn_id: 'A0', request_id: sent.request_id })
        await sleeping
        start('A0')
        receive({ type: 'text.output.delta', turn_id: 'A0', text: 'old' })
        globals.setSample('A0'); globals.emitFrame()
        receive({ type: 'turn.end', turn_id: 'A0' })
        receive({ type: 'session.snapshot', state_epoch: 'e', revision: 2, state: {
          service: { status: 'unavailable', reason: 'unknown' }, conversation: { state: 'ended', phase: 'waiting_playback' },
          audio_input: { source: null, status: 'unavailable', source_revision: 0, capture_turn_id: null },
        } })
        globals.setSample(null); globals.emitFrame()
        expect(receipts()).toEqual([])
        receive({ type: 'session.state', protocol_version: 3, state: 'connected', service_snapshot: 'v1', state_epoch: 'f', generation: 1 })
        receive({ type: 'session.snapshot', state_epoch: 'f', revision: 1, state: {
          service: { status: 'ready' }, conversation: { state: 'ended', phase: 'waiting_playback' },
          audio_input: { source: null, status: 'unavailable', source_revision: 0, capture_turn_id: null },
        } })
        start('A1')
        globals.setSample('A1'); globals.emitFrame()
        expect(receipts()).toEqual([{ type: 'playback.ended', session_id: 'voice-1', turn_id: 'A0', disposition: 'played' }])
        receive({ type: 'playback.stop', turn_id: 'A1', disposition: 'retire' })
        start('A2')
        globals.setSample('A2'); globals.emitFrame()
        expect(receipts()).toHaveLength(1)
        globals.setSample('A0'); globals.emitFrame() // A stale stripe alone cannot re-open A0.
        expect(receipts()).toHaveLength(1)
        start('A0') // Fresh audio reuses the settled ID on execution f.
        receive({ type: 'text.output.delta', turn_id: 'A0', text: 'new' })
        receive({ type: 'audio.output.delta', turn_id: 'A0', subtitles: [{ source: 'main', text: 'new subtitle' }] })
        receive({ type: 'turn.end', turn_id: 'A0' })
        expect(messages).toContainEqual({ type: 'bot_output', text: 'new' })
        expect(messages).toContainEqual({ type: 'audio_text', text: 'new subtitle' })
        expect(messages).toContainEqual({ type: 'message_record', message: { role: 'assistant', content: 'new' } })
        expect(ws.sent.map((wire: string) => JSON.parse(wire)).filter(frame => frame.type === 'conversation.stop')).toEqual([])
        globals.setSample('A0'); globals.emitFrame()
        expect(receipts().map(frame => frame.turn_id)).toEqual(['A0', 'A2'])
        start('A3')
        globals.setSample('A3'); globals.emitFrame()
        expect(receipts().map(frame => frame.turn_id)).toEqual(['A0', 'A2', 'A0'])
        start('A0') // A duplicate start in f must not re-arm its settled ID again.
        globals.setSample('A0'); globals.emitFrame()
        expect(receipts().map(frame => frame.turn_id)).toEqual(['A0', 'A2', 'A0'])
      } finally {
        scope.abort()
        await connection.dispose()
      }
    } finally {
      globals.restore()
    }
  })

  test('an explicit playback.stop lifecycle signal ends the current turn without stripe evidence', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { ws } = await connectReady(createConfig(), video)
      globals.setSample('A0')
      globals.emitFrame()
      // DH2D idle frames are undecodable, so the A-to-idle boundary comes
      // from the explicit protocol lifecycle signal naming the tracked
      // turn, never from frames.
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'voice-1', turn_id: 'A0' }))
      let playbackFrames = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'playback.ended')
      expect(playbackFrames).toEqual([
        { type: 'playback.ended', session_id: 'voice-1', turn_id: 'A0' },
      ])
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'voice-1', turn_id: 'A0' }))
      globals.setSample(null)
      globals.emitFrame()
      playbackFrames = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'playback.ended')
      expect(playbackFrames).toEqual([
        { type: 'playback.ended', session_id: 'voice-1', turn_id: 'A0' },
      ])
    } finally {
      globals.restore()
    }
  })

  test('a playback.stop for a retired turn never retires the currently tracked turn', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { ws } = await connectReady(createConfig(), video)
      globals.setSample('A0')
      globals.emitFrame()
      globals.setSample('A1')
      globals.emitFrame()
      // The stripe transition retired A0 and the tracker now holds A1; a
      // late stop still targeting A0 must not retire A1.
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'voice-1', turn_id: 'A0' }))
      let playbackFrames = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'playback.ended')
      expect(playbackFrames).toEqual([
        { type: 'playback.ended', session_id: 'voice-1', turn_id: 'A0' },
      ])
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'voice-1', turn_id: 'A1' }))
      playbackFrames = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'playback.ended')
      expect(playbackFrames).toEqual([
        { type: 'playback.ended', session_id: 'voice-1', turn_id: 'A0' },
        { type: 'playback.ended', session_id: 'voice-1', turn_id: 'A1' },
      ])
    } finally {
      globals.restore()
    }
  })

  test('accepted stop before playback observer setup retains its receipt obligation', async () => {
    const globals = setupGlobals()
    const scope = abortable()
    try {
      const video = fakeVideo()
      const connecting = withChild(scope, child => connectVoiceClient(logger, { video }, createConfig(), child))
      await flushMicrotasks()
      const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]
      ws.open()
      await flushMicrotasks()
      ws.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'canonical-avatar' }))
      ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 3 }))
      await flushMicrotasks()
      ws.receive(JSON.stringify({ type: 'audio.output.start', session_id: 'voice-1', turn_id: 'B2' }))
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'voice-1', turn_id: 'B2' }))
      const receipts = () => ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'playback.ended')
      expect(receipts()).toEqual([{ type: 'playback.ended', session_id: 'voice-1', turn_id: 'B2' }])
      const pc = FakeRTCPeerConnection.instances[FakeRTCPeerConnection.instances.length - 1]
      pc.dispatch('track', { track: { kind: 'video' }, streams: [{ id: 's' }] })
      pc.dispatch('track', { track: { kind: 'audio' }, streams: [{ id: 's' }] })
      video.dispatch('canplay')
      await connecting
      expect(receipts()).toEqual([{ type: 'playback.ended', session_id: 'voice-1', turn_id: 'B2' }])
      globals.setSample('B2')
      globals.emitFrame()
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'voice-1', turn_id: 'B2' }))
      expect(receipts()).toHaveLength(1)
    } finally {
      scope.abort()
      globals.restore()
    }
  })

  test.each([false, true])('accepted output stop before its first stripe emits one receipt (other current: %s)', async (otherCurrent) => {
    const globals = setupGlobals()
    try {
      const { ws } = await connectReady(createConfig(), fakeVideo())
      if (otherCurrent) {
        globals.setSample('A0')
        globals.emitFrame()
      }
      ws.receive(JSON.stringify({ type: 'audio.output.start', session_id: 'voice-1', turn_id: 'B2' }))
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'foreign', turn_id: 'B2' }))
      const receipts = () => ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'playback.ended')
      expect(receipts()).toEqual([])
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'voice-1', turn_id: 'B2' }))
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'voice-1', turn_id: 'B2' }))
      expect(receipts()).toEqual([{ type: 'playback.ended', session_id: 'voice-1', turn_id: 'B2' }])
      // A late stopped-turn stripe must not retire A0 or reopen B2.
      globals.setSample('B2')
      globals.emitFrame()
      expect(receipts()).toHaveLength(1)
      if (otherCurrent) {
        ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'voice-1', turn_id: 'A0' }))
        expect(receipts()).toEqual([
          { type: 'playback.ended', session_id: 'voice-1', turn_id: 'B2' },
          { type: 'playback.ended', session_id: 'voice-1', turn_id: 'A0' },
        ])
      }
    } finally {
      globals.restore()
    }
  })

  test('a playback.stop for a queued turn never retires the currently tracked turn', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { ws } = await connectReady(createConfig(), video)
      globals.setSample('A0')
      globals.emitFrame()
      // A stop naming a turn that is not the tracked one (for example a
      // queued turn) must not end the tracked turn's playback.
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'voice-1', turn_id: 'B2' }))
      let playbackFrames = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'playback.ended')
      expect(playbackFrames).toEqual([])
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'voice-1', turn_id: 'A0' }))
      playbackFrames = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'playback.ended')
      expect(playbackFrames).toEqual([
        { type: 'playback.ended', session_id: 'voice-1', turn_id: 'A0' },
      ])
    } finally {
      globals.restore()
    }
  })

  test('a playback.stop for another voice session is ignored', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { ws } = await connectReady(createConfig(), video)
      globals.setSample('A0')
      globals.emitFrame()
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'voice-2', turn_id: 'A0' }))
      let playbackFrames = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'playback.ended')
      expect(playbackFrames).toEqual([])
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'voice-1', turn_id: 'A0' }))
      playbackFrames = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'playback.ended')
      expect(playbackFrames).toEqual([
        { type: 'playback.ended', session_id: 'voice-1', turn_id: 'A0' },
      ])
    } finally {
      globals.restore()
    }
  })

  test('a playback.stop without a turn id still ends the tracked turn', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { ws } = await connectReady(createConfig(), video)
      globals.setSample('A0')
      globals.emitFrame()
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'voice-1' }))
      const playbackFrames = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'playback.ended')
      expect(playbackFrames).toEqual([
        { type: 'playback.ended', session_id: 'voice-1', turn_id: 'A0' },
      ])
    } finally {
      globals.restore()
    }
  })
})

describe('voice-client sleep with text sequencing', () => {
  test('sends conversation.stop once after the accepted turn plays out', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { ws, connection } = await connectReady(createConfig(), video)
      await sendVoiceClientMessage(ws as any, connection.voice, { type: 'sleep', text: '再见' })
      const input = ws.sent.map((d: string) => JSON.parse(d)).find((m: any) => m.type === 'text.input')!
      expect(input.text).toBe('再见')
      ws.receive(JSON.stringify({
        type: 'text.accepted', session_id: 'voice-1', request_id: input.request_id, turn_id: 'A1',
      }))
      globals.setSample('B0')
      globals.emitFrame()
      globals.setSample('A1')
      globals.emitFrame()
      globals.setSample('A1')
      globals.emitFrame()
      // Invalid stripes never count as a transition.
      globals.setSample(null)
      globals.emitFrame()
      let stops = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'conversation.stop')
      expect(stops).toEqual([])
      globals.setSample('B2')
      globals.emitFrame()
      stops = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'conversation.stop')
      expect(stops).toEqual([
        { type: 'conversation.stop', session_id: 'voice-1' },
      ])
      globals.setSample('C3')
      globals.emitFrame()
      stops = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'conversation.stop')
      expect(stops).toHaveLength(1)
    } finally {
      globals.restore()
    }
  })

  test('a stale turn observation never completes the pending sleep stop', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { ws, connection } = await connectReady(createConfig(), video)
      await sendVoiceClientMessage(ws as any, connection.voice, { type: 'sleep', text: '再见' })
      const input = ws.sent.map((d: string) => JSON.parse(d)).find((m: any) => m.type === 'text.input')!
      ws.receive(JSON.stringify({
        type: 'text.accepted', session_id: 'voice-1', request_id: input.request_id, turn_id: 'A1',
      }))
      globals.setSample('B0')
      globals.emitFrame()
      globals.setSample('A1')
      globals.emitFrame()
      // B0's boundary was already confirmed by the A1 transition; the late
      // stale B0 frame must never read as a transition away from A1.
      globals.setSample('B0')
      globals.emitFrame()
      globals.setSample('A1')
      globals.emitFrame()
      let stops = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'conversation.stop')
      expect(stops).toEqual([])
      // Only a genuinely new turn completes the sleep.
      globals.setSample('B2')
      globals.emitFrame()
      stops = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'conversation.stop')
      expect(stops).toEqual([
        { type: 'conversation.stop', session_id: 'voice-1' },
      ])
    } finally {
      globals.restore()
    }
  })

  test('a stale retired turn after an explicit media end never completes the pending sleep stop', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { ws, connection } = await connectReady(createConfig(), video)
      await sendVoiceClientMessage(ws as any, connection.voice, { type: 'sleep', text: '再见' })
      const input = ws.sent.map((d: string) => JSON.parse(d)).find((m: any) => m.type === 'text.input')!
      ws.receive(JSON.stringify({
        type: 'text.accepted', session_id: 'voice-1', request_id: input.request_id, turn_id: 'A1',
      }))
      globals.setSample('B0')
      globals.emitFrame()
      globals.setSample('A1')
      globals.emitFrame()
      // The accepted turn A1 ends through the explicit lifecycle signal;
      // B0 and A1 stay retired for the rest of this connection generation.
      ws.receive(JSON.stringify({ type: 'playback.stop', session_id: 'voice-1', turn_id: 'A1' }))
      // A stale retired B0 frame arriving after the media end must never be
      // reported as a turn observation, so it must not complete the
      // deferred sleep stop of A1.
      globals.setSample('B0')
      globals.emitFrame()
      globals.setSample('B0')
      globals.emitFrame()
      let stops = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'conversation.stop')
      expect(stops).toEqual([])
      // The pending sleep survives the stale frames and still completes
      // only on a genuinely new validated turn.
      globals.setSample('B2')
      globals.emitFrame()
      stops = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'conversation.stop')
      expect(stops).toEqual([
        { type: 'conversation.stop', session_id: 'voice-1' },
      ])
    } finally {
      globals.restore()
    }
  })

  test('never sends conversation.stop while the accepted turn keeps playing', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { ws, connection } = await connectReady(createConfig(), video)
      await sendVoiceClientMessage(ws as any, connection.voice, { type: 'sleep', text: '再见' })
      const input = ws.sent.map((d: string) => JSON.parse(d)).find((m: any) => m.type === 'text.input')!
      ws.receive(JSON.stringify({
        type: 'text.accepted', session_id: 'voice-1', request_id: input.request_id, turn_id: 'A1',
      }))
      for (let i = 0; i < 3; i++) {
        globals.setSample('A1')
        globals.emitFrame()
        globals.setSample(null)
        globals.emitFrame()
      }
      const stops = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'conversation.stop')
      expect(stops).toEqual([])
    } finally {
      globals.restore()
    }
  })

  test('a new input cancels the pending sleep with text', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { ws, connection } = await connectReady(createConfig(), video)
      await sendVoiceClientMessage(ws as any, connection.voice, { type: 'sleep', text: '再见' })
      const input = ws.sent.map((d: string) => JSON.parse(d)).find((m: any) => m.type === 'text.input')!
      ws.receive(JSON.stringify({
        type: 'text.accepted', session_id: 'voice-1', request_id: input.request_id, turn_id: 'A1',
      }))
      globals.setSample('A1')
      globals.emitFrame()
      await sendVoiceClientMessage(ws as any, connection.voice, { type: 'input', text: '等一下' })
      globals.setSample('B2')
      globals.emitFrame()
      const stops = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'conversation.stop')
      expect(stops).toEqual([])
    } finally {
      globals.restore()
    }
  })

  test('a pending sleep with text never stops after disconnect', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { ws, connection, scope } = await connectReady(createConfig(), video)
      await sendVoiceClientMessage(ws as any, connection.voice, { type: 'sleep', text: '再见' })
      const input = ws.sent.map((d: string) => JSON.parse(d)).find((m: any) => m.type === 'text.input')!
      ws.receive(JSON.stringify({
        type: 'text.accepted', session_id: 'voice-1', request_id: input.request_id, turn_id: 'A1',
      }))
      globals.setSample('A1')
      globals.emitFrame()
      await disconnectVoiceClient(logger, connection, { video }, abortable())
      scope.abort()
      globals.setSample('B2')
      globals.emitFrame()
      const stops = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'conversation.stop')
      expect(stops).toEqual([])
    } finally {
      globals.restore()
    }
  })

  test('wakeup with text through the connection sends start then input', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { ws, connection } = await connectReady(createConfig(), video)
      await sendVoiceClientMessage(ws as any, connection.voice, { type: 'wakeup', text: '你好' })
      const frames = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type !== 'session.start')
      expect(frames.map((f: any) => f.type)).toEqual(['conversation.start', 'text.input'])
      expect(frames[1].text).toBe('你好')
    } finally {
      globals.restore()
    }
  })
})

const inputIdentity = { session_id: 'voice-1', state_epoch: 'input-epoch', source_revision: 1 }
async function prepareMicrophone(ws: FakeWebSocket) {
  ws.receive(JSON.stringify({ type: 'audio.input.prepare', ...inputIdentity }))
  await flushMicrotasks()
}

describe('voice-client microphone input', () => {
  test('Xunfei snapshot drives and replays listening without acquiring a frontend microphone', async () => {
    const globals = setupGlobals()
    try {
      const { ws, connection } = await connectReady(createConfig({ audioInput: true }), fakeVideo())
      ws.receive(JSON.stringify({ type: 'session.snapshot', session_id: 'voice-1', state_epoch: 'e', revision: 1,
        state: { conversation: { state: 'voice', phase: 'capturing' },
          audio_input: { source: 'xunfei', status: 'capturing', source_revision: 1, capture_turn_id: 'A' } } }))
      const messages: any[] = []
      connection.on('message', message => messages.push(message))
      expect(messages).toEqual([{ type: 'status_change', status: 'listening' }])
      expect(FakeMicrophoneAudioContext.instances).toHaveLength(0)
      expect(ws.sent).toHaveLength(1)
    } finally { globals.restore() }
  })
  test('no microphone is opened when audio input is disabled', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      await connectReady(createConfig(), video)
      expect(FakeMicrophoneAudioContext.instances.length).toBe(0)
    } finally {
      globals.restore()
    }
  })

  test('sends microphone PCM as audio.input.delta control followed by binary only during capture', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { ws } = await connectReady(createConfig({ audioInput: true }), video)
      expect(FakeMicrophoneAudioContext.instances).toHaveLength(0)
      await prepareMicrophone(ws)
      globals.triggerMicrophone(new Float32Array([0, 0.5, -0.5, 1]))
      // Ready but not capturing: only handshake and ready acknowledgement.
      expect(ws.sent.length).toBe(2)
      ws.receive(JSON.stringify({ type: 'capture.start', ...inputIdentity, turn_id: 't1' }))
      globals.triggerMicrophone(new Float32Array([0, 0.5, -0.5, 1]))
      expect(ws.sent.length).toBe(5)
      expect(JSON.parse(ws.sent[2])).toEqual({ type: 'capture.started', ...inputIdentity, turn_id: 't1' })
      expect(JSON.parse(ws.sent[3])).toEqual({
        type: 'audio.input.delta', direction: 'input', ...inputIdentity, turn_id: 't1', byte_count: 8,
      })
      expect(ws.sent[4]).toBeInstanceOf(Uint8Array)
      expect(Array.from(ws.sent[4] as Uint8Array)).toEqual([0, 0, 0, 0x40, 0x01, 0xc0, 0xff, 0x7f])
      ws.receive(JSON.stringify({ type: 'capture.stop', ...inputIdentity, turn_id: 't1' }))
      globals.triggerMicrophone(new Float32Array([0.5]))
      expect(ws.sent.length).toBe(6)
      expect(FakeMicrophoneAudioContext.instances).toHaveLength(1)
    } finally {
      globals.restore()
    }
  })

  test('resamples the microphone to 16 kHz PCM16', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      globals.setMicrophoneSampleRate(48000)
      const { ws } = await connectReady(createConfig({ audioInput: true }), video)
      await prepareMicrophone(ws)
      ws.receive(JSON.stringify({ type: 'capture.start', ...inputIdentity, turn_id: 't1' }))
      const tone = new Float32Array(4800)
      for (let index = 0; index < tone.length; index++) {
        tone[index] = 0.5 * Math.sin((2 * Math.PI * 1000 * index) / 48000)
      }
      globals.triggerMicrophone(tone)
      expect(ws.sent.length).toBe(5)
      const pcm = ws.sent[4] as Uint8Array
      expect(JSON.parse(ws.sent[3])).toEqual({
        type: 'audio.input.delta', direction: 'input', ...inputIdentity, turn_id: 't1',
        byte_count: pcm.byteLength,
      })
      // 100 ms at 16 kHz, less the anti-alias filter's fixed start-up window.
      expect(pcm.byteLength).toBeGreaterThan(3000)
      expect(pcm.byteLength).toBeLessThanOrEqual(3200)
      expect(pcm.some(byte => byte !== 0)).toBe(true)
    } finally {
      globals.restore()
    }
  })

  test('unreconciled MediaStream override reports unavailable and never stops application tracks', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const stream = new FakeMicrophoneStream()
      const { connection, ws } = await connectReady(
        createConfig({ audioInput: stream as unknown as MediaStream }), video)
      await prepareMicrophone(ws)
      await disconnectVoiceClient(logger, connection, { video }, abortable())
      expect(stream.audioTracks[0].stop).not.toHaveBeenCalled()
      expect(FakeMicrophoneAudioContext.instances).toHaveLength(0)
      expect(JSON.parse(ws.sent[ws.sent.length - 1])).toEqual({
        type: 'audio.input.error', ...inputIdentity, code: 'unavailable',
      })
    } finally {
      globals.restore()
    }
  })

  test('stops the acquired microphone stream on disconnect', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { connection, ws } = await connectReady(createConfig({ audioInput: true }), video)
      await prepareMicrophone(ws)
      const stream = FakeMicrophoneStream.instances[0]
      await disconnectVoiceClient(logger, connection, { video }, abortable())
      expect(stream.audioTracks[0].stop).toHaveBeenCalled()
      expect(FakeMicrophoneAudioContext.instances[0].closed).toBe(true)
    } finally {
      globals.restore()
    }
  })
})

describe('sendVoiceClientMessage', () => {
  function setup() {
    const ws = new FakeWebSocket('ws://client:8300/ws')
    ws.open()
    const adapter = createVoiceMessageAdapter({ sessionId: 'voice-1' })
    return { ws, adapter }
  }

  test('wakeup while inactive sends conversation.start only', async () => {
    const { ws, adapter } = setup()
    await sendVoiceClientMessage(ws as any, adapter, { type: 'wakeup' })
    expect(ws.sent.map((d: string) => JSON.parse(d))).toEqual([
      { type: 'conversation.start', session_id: 'voice-1' },
    ])
  })

  test('wakeup with text sends conversation.start then text.input', async () => {
    const { ws, adapter } = setup()
    await sendVoiceClientMessage(ws as any, adapter, { type: 'wakeup', text: '你好' })
    const frames = ws.sent.map((d: string) => JSON.parse(d))
    expect(frames).toHaveLength(2)
    expect(frames[0]).toEqual({ type: 'conversation.start', session_id: 'voice-1' })
    expect(frames[1].type).toBe('text.input')
    expect(frames[1].session_id).toBe('voice-1')
    expect(frames[1].text).toBe('你好')
    expect(typeof frames[1].request_id).toBe('string')
    expect(frames[1].request_id.length).toBeGreaterThan(0)
  })

  test('wakeup with text sends both frames even while the conversation is active', async () => {
    const { ws, adapter } = setup()
    adapter.ingest({ type: 'conversation.state', session_id: 'voice-1', state: 'voice' })
    await sendVoiceClientMessage(ws as any, adapter, { type: 'wakeup', text: '你好' })
    expect(ws.sent.map((d: string) => JSON.parse(d)).map((f: any) => f.type)).toEqual([
      'conversation.start', 'text.input',
    ])
  })

  test('wakeup with blank text keeps the no-text wakeup behavior', async () => {
    const { ws, adapter } = setup()
    adapter.ingest({ type: 'conversation.state', session_id: 'voice-1', state: 'voice' })
    await sendVoiceClientMessage(ws as any, adapter, { type: 'wakeup', text: '   ' })
    expect(ws.sent.map((d: string) => JSON.parse(d))).toEqual([
      { type: 'conversation.start', session_id: 'voice-1' },
    ])
  })

  test('sleep sends conversation.stop', async () => {
    const { ws, adapter } = setup()
    await sendVoiceClientMessage(ws as any, adapter, { type: 'sleep' })
    expect(ws.sent.map((d: string) => JSON.parse(d))).toEqual([
      { type: 'conversation.stop', session_id: 'voice-1' },
    ])
  })

  test('sleep with text sends text.input only and defers the stop', async () => {
    const { ws, adapter } = setup()
    await sendVoiceClientMessage(ws as any, adapter, { type: 'sleep', text: '再见' })
    const frames = ws.sent.map((d: string) => JSON.parse(d))
    expect(frames).toHaveLength(1)
    expect(frames[0].type).toBe('text.input')
    expect(frames[0].session_id).toBe('voice-1')
    expect(frames[0].text).toBe('再见')
    expect(typeof frames[0].request_id).toBe('string')
  })

  test('sleep with blank text keeps the immediate conversation.stop', async () => {
    const { ws, adapter } = setup()
    await sendVoiceClientMessage(ws as any, adapter, { type: 'sleep', text: '  ' })
    expect(ws.sent.map((d: string) => JSON.parse(d))).toEqual([
      { type: 'conversation.stop', session_id: 'voice-1' },
    ])
  })

  test('text input sends text.input with request_id', async () => {
    const { ws, adapter } = setup()
    await sendVoiceClientMessage(ws as any, adapter, { type: 'input', text: 'hello' })
    const frame = JSON.parse(ws.sent[0])
    expect(frame.type).toBe('text.input')
    expect(frame.text).toBe('hello')
    expect(typeof frame.request_id).toBe('string')
  })

  test('input with bot_text is rejected instead of silently dropped', async () => {
    const { ws, adapter } = setup()
    await expect(sendVoiceClientMessage(ws as any, adapter, {
      type: 'input', bot_text: 'I will say exactly this text.',
    })).rejects.toThrow(/bot_text/)
    expect(ws.sent).toEqual([])
  })

  test('input with text and bot_text sends no frame before failing', async () => {
    const { ws, adapter } = setup()
    await expect(sendVoiceClientMessage(ws as any, adapter, {
      type: 'input', text: 'hello', bot_text: 'verbatim',
    })).rejects.toThrow(/bot_text/)
    expect(ws.sent).toEqual([])
  })

  function setupPendingSleep() {
    const ws = new FakeWebSocket('ws://client:8300/ws')
    ws.open()
    const deferred: any[] = []
    const adapter = createVoiceMessageAdapter({
      sessionId: 'voice-1',
      onClientSend: frame => deferred.push(frame),
    })
    const stops = () => deferred.filter(frame => frame.type === 'conversation.stop')
    return { ws, adapter, stops }
  }

  async function armPendingSleepStop() {
    const ctx = setupPendingSleep()
    await sendVoiceClientMessage(ctx.ws as any, ctx.adapter, { type: 'sleep', text: '再见' })
    const input = ctx.ws.sent.map((d: string) => JSON.parse(d)).find((m: any) => m.type === 'text.input')!
    ctx.adapter.ingest({
      type: 'text.accepted', session_id: 'voice-1', request_id: input.request_id, turn_id: 'A1',
    })
    return ctx
  }

  test('an armed pending sleep still sends its deferred stop without interruption', async () => {
    const { adapter, stops } = await armPendingSleepStop()
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('B2')
    expect(stops()).toEqual([
      { type: 'conversation.stop', session_id: 'voice-1' },
    ])
  })

  test('an input with blank text still retires the pending sleep sequence', async () => {
    const { ws, adapter, stops } = await armPendingSleepStop()
    await sendVoiceClientMessage(ws as any, adapter, { type: 'input', text: '   ' })
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('B2')
    expect(stops()).toEqual([])
  })

  test('an input without text still retires the pending sleep sequence', async () => {
    const { ws, adapter, stops } = await armPendingSleepStop()
    await sendVoiceClientMessage(ws as any, adapter, { type: 'input' })
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('B2')
    expect(stops()).toEqual([])
  })

  test('a rejected bot_text input still retires the pending sleep sequence', async () => {
    const { ws, adapter, stops } = await armPendingSleepStop()
    await expect(sendVoiceClientMessage(ws as any, adapter, {
      type: 'input', text: 'hello', bot_text: 'verbatim',
    })).rejects.toThrow(/bot_text/)
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('B2')
    expect(stops()).toEqual([])
  })

  test('asr_session start maps to conversation.start', async () => {
    const { ws, adapter } = setup()
    await sendVoiceClientMessage(ws as any, adapter, { type: 'asr_session', command: 'start' })
    expect(ws.sent.map((d: string) => JSON.parse(d))).toEqual([
      { type: 'conversation.start', session_id: 'voice-1' },
    ])
  })

  test('asr_session stop maps to conversation.stop', async () => {
    const { ws, adapter } = setup()
    await sendVoiceClientMessage(ws as any, adapter, { type: 'asr_session', command: 'stop' })
    expect(ws.sent.map((d: string) => JSON.parse(d))).toEqual([
      { type: 'conversation.stop', session_id: 'voice-1' },
    ])
  })

  test('asr_session with should_respond true maps to conversation lifecycle', async () => {
    const { ws, adapter } = setup()
    await sendVoiceClientMessage(ws as any, adapter, {
      type: 'asr_session', command: 'start', should_respond: true,
    })
    expect(ws.sent.map((d: string) => JSON.parse(d))).toEqual([
      { type: 'conversation.start', session_id: 'voice-1' },
    ])
  })

  test('asr_session with should_respond false is rejected instead of silently dropped', async () => {
    const { ws, adapter } = setup()
    await expect(sendVoiceClientMessage(ws as any, adapter, {
      type: 'asr_session', command: 'start', should_respond: false,
    })).rejects.toThrow(/should_respond/)
    expect(ws.sent).toEqual([])
  })

  test('asr_session with an unknown command is rejected', async () => {
    const { ws, adapter } = setup()
    await expect(sendVoiceClientMessage(ws as any, adapter, {
      type: 'asr_session', command: 'nonsense' as any,
    })).rejects.toThrow(/asr_session/)
    expect(ws.sent).toEqual([])
  })

  test('config and ping frames are ignored', async () => {
    const { ws, adapter } = setup()
    await sendVoiceClientMessage(ws as any, adapter, { type: 'config' } as any)
    await sendVoiceClientMessage(ws as any, adapter, { type: 'ping', timestamp: 'now' } as any)
    expect(ws.sent).toEqual([])
  })
})

describe('disconnectVoiceClient', () => {
  test('stops playback watching and closes the connections', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { connection, ws, pc } = await connectReady(createConfig(), video)
      globals.setSample('A0')
      globals.emitFrame()
      await disconnectVoiceClient(logger, connection, { video }, abortable())
      globals.setSample('A1')
      globals.emitFrame()
      const playbackFrames = ws.sent.map((d: string) => JSON.parse(d)).filter((m: any) => m.type === 'playback.ended')
      expect(playbackFrames).toEqual([])
      expect(ws.closed).toBe(true)
      expect(pc.closed).toBe(true)
    } finally {
      globals.restore()
    }
  })

  test('fences stale connection callbacks, drops queued events, and clears the video source', async () => {
    const globals = setupGlobals()
    try {
      const video = fakeVideo()
      const { connection, ws } = await connectReady(createConfig(), video)
      const messages: any[] = []
      const audio: any[] = []
      connection.on('message', m => messages.push(m))
      connection.on('audio', a => audio.push(a))
      expect(video.srcObject).toEqual({ id: 's' })
      await disconnectVoiceClient(logger, connection, { video }, abortable())
      // Late traffic from the retired connection must never reach the app.
      ws.receive(JSON.stringify({ type: 'text.output.delta', session_id: 'voice-1', turn_id: 't1', text: 'late' }))
      ws.receive(new ArrayBuffer(8))
      globals.setSample('B2')
      globals.emitFrame()
      expect(messages).toEqual([])
      expect(audio).toEqual([])
      expect(video.srcObject).toBeNull()
    } finally {
      globals.restore()
    }
  })
})

type StripePipelineFactory = typeof hooks.dh2d.createAvatarStripeTrackPipeline
type StripeSource = NonNullable<ReturnType<StripePipelineFactory>>

class SyntheticAvatarStream {
  constructor(private readonly tracks: MediaStreamTrack[]) {}
  getTracks() { return this.tracks.slice() }
  getVideoTracks() { return this.tracks.filter(track => track.kind === 'video') }
  getAudioTracks() { return this.tracks.filter(track => track.kind === 'audio') }
}

function liveAvatarTrack(kind: 'video' | 'audio') {
  return { kind, readyState: 'live' } as MediaStreamTrack
}

function syntheticStripePipeline({ rawStream, onPipelineError }: Parameters<StripePipelineFactory>[0]) {
  const retirement = deferred<void>()
  let active = true
  const source = {
    stream: new SyntheticAvatarStream([liveAvatarTrack('video'), ...rawStream.getAudioTracks()]) as unknown as MediaStream,
    get active() { return active },
    retired: retirement.promise,
    stats: {
      hits: 0, duplicateHits: 0, misses: 0, startupMisses: 0, invalidTimestampMisses: 0,
      prunedSkipped: 0, evictions: 0, unsupportedFrames: 0, extractionFailures: 0, untaggedFrames: 0,
    },
    setObserving: jest.fn(),
    resetPresentationTracking: jest.fn(),
    consumeForFrame: jest.fn<ReturnType<StripeSource['consumeForFrame']>, Parameters<StripeSource['consumeForFrame']>>(
      () => ({ kind: 'miss', reason: 'not_found' })),
    dispose: jest.fn(() => { active = false }),
  } satisfies StripeSource
  return {
    source, rawStream, retirement,
    fail() {
      active = false
      onPipelineError!('track_processor_stream_error')
    },
  }
}

describe('voice avatar stripe track pipeline', () => {
  let cleanup: (() => Promise<void>) | undefined

  afterEach(async () => {
    await cleanup?.()
    cleanup = undefined
  })

  async function start({ hasRvfc = true } = {}) {
    const globals = setupGlobals()
    const originalMediaStream = Object.getOwnPropertyDescriptor(globalThis, 'MediaStream')
    Object.defineProperty(globalThis, 'MediaStream', { configurable: true, value: SyntheticAvatarStream })
    const pipelines: ReturnType<typeof syntheticStripePipeline>[] = []
    const factory = jest.spyOn(hooks.dh2d, 'createAvatarStripeTrackPipeline').mockImplementation(options => {
      const pipeline = syntheticStripePipeline(options)
      pipelines.push(pipeline)
      return pipeline.source
    })
    const createReadback = jest.spyOn(hooks.dh2d, 'createAvatarStripeReadback').mockReturnValue(null)
    const scope = abortable()
    const video = Object.assign(fakeVideo(), {
      load: jest.fn(),
      play: jest.fn<Promise<void>, []>().mockResolvedValue(undefined),
    })
    const sampleFrame = jest.fn(hooks.dh2d.createAvatarFrameSampler(video))
    hooks.dh2d.createAvatarFrameSampler = () => sampleFrame
    let srcObject: MediaProvider | null = null
    const attach = jest.fn((stream: MediaProvider | null) => { srcObject = stream })
    Object.defineProperty(video, 'srcObject', { get: () => srcObject, set: attach })
    type RequestFrame = NonNullable<ReturnType<typeof hooks.dh2d.createAvatarFrameRequester>>
    let nextFrame: Parameters<RequestFrame>[0] | undefined
    const requestFrame: RequestFrame = callback => {
      const frame: typeof callback = (now, metadata) => {
        if (nextFrame === frame) nextFrame = undefined
        callback(now, metadata)
      }
      nextFrame = frame
      return () => { if (nextFrame === frame) nextFrame = undefined }
    }
    const requester = jest.fn(() => hasRvfc ? requestFrame : null)
    hooks.dh2d.createAvatarFrameRequester = requester
    const log = jest.fn<void, unknown[]>()
    const connecting = connectVoiceClient(createLogger({ debug: log, log, warn: log, error: log }),
      { video }, createConfig(), scope)
    void connecting.catch(() => {})
    let connection: Awaited<typeof connecting> | undefined
    cleanup = async () => {
      try {
        for (const { retirement } of pipelines) retirement.resolve()
        if (connection) await connection.dispose()
        else scope.abort()
        await connecting.catch(() => {})
      } finally {
        factory.mockRestore()
        createReadback.mockRestore()
        if (originalMediaStream) Object.defineProperty(globalThis, 'MediaStream', originalMediaStream)
        else Reflect.deleteProperty(globalThis, 'MediaStream')
        globals.restore()
      }
    }
    const [ws] = FakeWebSocket.instances
    const [pc] = FakeRTCPeerConnection.instances
    ws.open()
    await Promise.resolve()
    ws.receive(JSON.stringify({ type: 'dh_2d_session_ready', session_id: 'canonical-avatar' }))
    ws.receive(JSON.stringify({ type: 'session.state', session_id: 'voice-1', state: 'connected', protocol_version: 3 }))
    const remoteVideo = liveAvatarTrack('video')
    const remoteAudio = liveAvatarTrack('audio')
    const sharedStream = new SyntheticAvatarStream([remoteVideo, remoteAudio])
    const track = (track: MediaStreamTrack, streams = [sharedStream]) => pc.dispatch('track', { track, streams })
    const pair = () => { track(remoteVideo); track(remoteAudio) }
    const ready = async () => {
      video.dispatch('canplay')
      connection = await connecting
      video.play.mockClear()
      return connection
    }
    let presentedFrames = 0
    const present = (turnId: string, pipeline?: typeof pipelines[number]) => {
      const tagUs = ++presentedFrames * 40_000 + 1
      if (pipeline) {
        pipeline.source.consumeForFrame.mockReturnValueOnce({ kind: 'hit', sample: {
          packet: { turnId, rawAudioActive: true }, tokens: [turnId], failures: 0,
          width: 64, height: 12, tagUs, copyStartMs: 1, copyEndMs: 2, predecodeStartMs: 3, predecodeEndMs: 4,
        } })
      } else {
        globals.setSample(turnId)
      }
      expect(nextFrame).toBeDefined()
      const metadata = { mediaTime: tagUs / 1_000_000, presentedFrames }
      nextFrame!(5, metadata)
      return metadata
    }
    const receipts = () => ws.sent.map(data => JSON.parse(data))
      .filter(frame => frame.type === 'playback.ended').map(frame => frame.turn_id)
    const logged = (line: string) => log.mock.calls.some(args => args.some(arg => typeof arg === 'string' && arg.includes(line)))
    return {
      video, attach, factory, requester, pipelines, createReadback, sampleFrame, track, pair, ready,
      remoteVideo, remoteAudio, sharedStream, present, receipts, log, logged, pendingFrame: () => nextFrame!,
      connecting, abort: scope.abort,
    }
  }

  test.each([
    ['video', 'shared'], ['audio', 'shared'],
    ['video', 'separate'], ['audio', 'separate'],
    ['video', 'empty'], ['audio', 'empty'],
  ])('assembles a live track pair with %s first and %s event streams', async (first, layout) => {
    const ctx = await start()
    const tracks = first === 'video' ? [ctx.remoteVideo, ctx.remoteAudio] : [ctx.remoteAudio, ctx.remoteVideo]
    const streams = (track: MediaStreamTrack) => layout === 'shared' ? [ctx.sharedStream]
      : layout === 'separate' ? [new SyntheticAvatarStream([track])] : []
    ctx.track(tracks[0], streams(tracks[0]))
    expect(ctx.video.srcObject).toBeNull()
    expect(ctx.factory).not.toHaveBeenCalled()

    ctx.track(tracks[1], streams(tracks[1]))
    expect(ctx.factory).toHaveBeenCalledTimes(1)
    const [pipeline] = ctx.pipelines
    if (layout === 'shared') expect(pipeline.rawStream).toBe(ctx.sharedStream)
    expect(pipeline.rawStream.getVideoTracks()).toEqual([ctx.remoteVideo])
    expect(pipeline.rawStream.getAudioTracks()).toEqual([ctx.remoteAudio])
    expect(ctx.requester).toHaveBeenCalledWith(ctx.video)
    expect(ctx.requester.mock.invocationCallOrder[0]).toBeLessThan(ctx.factory.mock.invocationCallOrder[0])
    expect(ctx.video.srcObject).toBe(pipeline.source.stream)
    await ctx.ready()
    expect(pipeline.source.setObserving).toHaveBeenCalledWith(true)
    expect(ctx.createReadback).not.toHaveBeenCalled()
  })

  test('recovers from pipeline failure with only the selected tracks from a multi-track event stream', async () => {
    const ctx = await start()
    const mixedStream = new SyntheticAvatarStream([liveAvatarTrack('video'), liveAvatarTrack('audio'), ctx.remoteVideo, ctx.remoteAudio])
    ctx.track(ctx.remoteVideo, [mixedStream])
    ctx.track(ctx.remoteAudio, [mixedStream])
    expect(ctx.factory).toHaveBeenCalledTimes(1)
    const [options] = ctx.factory.mock.calls[0]
    expect(options.rawStream).not.toBe(mixedStream)
    expect(options.videoTrack).toBe(ctx.remoteVideo)
    expect(options.audioTrack).toBe(ctx.remoteAudio)
    await ctx.ready()
    const [pipeline] = ctx.pipelines
    expect(ctx.video.srcObject).toBe(pipeline.source.stream)

    pipeline.fail()
    expect(ctx.video.srcObject).toBe(pipeline.rawStream)
    const restoredVideo = pipeline.rawStream.getVideoTracks(), restoredAudio = pipeline.rawStream.getAudioTracks()
    expect(restoredVideo).toHaveLength(1)
    expect(restoredVideo[0]).toBe(ctx.remoteVideo)
    expect(restoredAudio).toHaveLength(1)
    expect(restoredAudio[0]).toBe(ctx.remoteAudio)
  })

  test.each(['initial attach', 'track replacement'])('stays detached when the video-track logger disposes during %s', async phase => {
    const ctx = await start()
    const replacing = phase === 'track replacement'
    let connection: Awaited<typeof ctx.connecting> | undefined
    if (replacing) {
      ctx.pair()
      connection = await ctx.ready()
      expect(ctx.video.srcObject).toBe(ctx.pipelines[0].source.stream)
    } else {
      ctx.track(ctx.remoteAudio)
    }
    ctx.log.mockImplementation((...args) => {
      if (args.includes('video track added')) {
        if (connection) void connection.dispose()
        else ctx.abort()
      }
    })
    ctx.attach.mockClear()

    ctx.track(replacing ? liveAvatarTrack('video') : ctx.remoteVideo)
    expect(ctx.video.srcObject).toBeNull()
    expect(ctx.attach.mock.calls).toEqual(replacing ? [[null]] : [])
    expect(ctx.factory).toHaveBeenCalledTimes(replacing ? 1 : 0)
    for (const { source } of ctx.pipelines) {
      expect(source.active).toBe(false)
      expect(source.dispose).toHaveBeenCalledTimes(1)
    }
    if (!replacing) await expect(ctx.connecting).rejects.toThrow('connection aborted')
  })

  test('stays detached when the frame requester disposes the connection and returns null', async () => {
    const ctx = await start({ hasRvfc: false })
    ctx.pair()
    const connection = await ctx.ready()
    expect(ctx.video.srcObject).toBe(ctx.sharedStream)
    ctx.requester.mockImplementationOnce(() => {
      void connection.dispose()
      return null
    })
    ctx.attach.mockClear()

    ctx.track(liveAvatarTrack('video'))
    expect(ctx.video.srcObject).toBeNull()
    expect(ctx.attach.mock.calls).toEqual([[null]])
  })

  test('retires a stripe pipeline returned after the factory aborts its connection', async () => {
    const ctx = await start()
    const create = ctx.factory.getMockImplementation()!
    ctx.factory.mockImplementationOnce(options => {
      const source = create(options)
      ctx.abort()
      return source
    })
    const settled = jest.fn()
    void ctx.connecting.then(settled, settled)

    ctx.pair()
    const [{ source, retirement }] = ctx.pipelines
    expect(source.dispose).toHaveBeenCalledTimes(1)
    expect(source.active).toBe(false)
    expect(ctx.video.srcObject).toBeNull()
    expect(ctx.attach).not.toHaveBeenCalled()
    await flushMicrotasks(20)
    expect(settled).not.toHaveBeenCalled()
    retirement.resolve()
    await expect(ctx.connecting).rejects.toThrow('connection aborted')
  })

  test.each(['video', 'audio'] as const)('rebuilds an event stream missing the selected %s track even without readyState', async missing => {
    const ctx = await start()
    const videoTrack = { kind: 'video' } as MediaStreamTrack
    const audioTrack = { kind: 'audio' } as MediaStreamTrack
    const otherTrack = { kind: missing } as MediaStreamTrack
    const incompleteStream = new SyntheticAvatarStream(missing === 'video' ? [otherTrack, audioTrack] : [videoTrack, otherTrack])
    ctx.track(videoTrack, [incompleteStream])
    ctx.track(audioTrack, [incompleteStream])
    expect(ctx.factory).toHaveBeenCalledTimes(1)
    const [options] = ctx.factory.mock.calls[0]
    expect(options.rawStream).not.toBe(incompleteStream)
    const tracks = options.rawStream.getTracks()
    expect(tracks).toHaveLength(2)
    expect(tracks[0]).toBe(videoTrack)
    expect(tracks[1]).toBe(audioTrack)
    await ctx.ready()
  })

  test('skips pipeline creation when the frame requester hook returns null', async () => {
    const ctx = await start({ hasRvfc: false })
    ctx.pair()
    expect(ctx.requester).toHaveBeenCalledWith(ctx.video)
    expect(ctx.factory).not.toHaveBeenCalled()
    expect(ctx.video.srcObject).toBe(ctx.sharedStream)
    await ctx.ready()
    expect(ctx.pendingFrame()).toBeUndefined()
  })

  test('ignores repeated events for the same track pair', async () => {
    const ctx = await start()
    ctx.pair()
    await ctx.ready()
    const frame = ctx.pendingFrame()
    const attachCount = ctx.attach.mock.calls.length
    ctx.track(ctx.remoteVideo, [])
    ctx.track(ctx.remoteAudio, [])
    expect(ctx.factory).toHaveBeenCalledTimes(1)
    expect(ctx.attach).toHaveBeenCalledTimes(attachCount)
    expect(ctx.pipelines[0].source.dispose).not.toHaveBeenCalled()
    expect(ctx.pendingFrame()).toBe(frame)
  })

  test('rebinds on replacement and preserves both the current and retired turns', async () => {
    const ctx = await start()
    ctx.pair()
    await ctx.ready()
    const [original] = ctx.pipelines
    ctx.present('A0', original)
    ctx.present('A1', original)
    expect(ctx.receipts()).toEqual(['A0'])
    const staleFrame = ctx.pendingFrame()
    const oldLookupCount = original.source.consumeForFrame.mock.calls.length

    const replacementVideo = liveAvatarTrack('video')
    ctx.track(replacementVideo, [])
    const replacement = ctx.pipelines[1]
    expect(replacement.rawStream.getVideoTracks()[0]).toBe(replacementVideo)
    expect(replacement.rawStream.getAudioTracks()[0]).toBe(ctx.remoteAudio)
    expect(original.source.dispose).toHaveBeenCalledTimes(1)
    expect(replacement.source.setObserving).toHaveBeenCalledWith(true)
    expect(ctx.video.srcObject).toBe(replacement.source.stream)
    expect(ctx.video.play).toHaveBeenCalledTimes(1)
    staleFrame(5, { mediaTime: 0.12, presentedFrames: 3 })
    expect(original.source.consumeForFrame).toHaveBeenCalledTimes(oldLookupCount)
    expect(replacement.source.consumeForFrame).not.toHaveBeenCalled()
    expect(ctx.sampleFrame).not.toHaveBeenCalled()
    original.fail()
    expect(ctx.video.srcObject).toBe(replacement.source.stream)
    expect(ctx.video.play).toHaveBeenCalledTimes(1)

    ctx.present('A0', replacement)
    expect(ctx.receipts()).toEqual(['A0'])
    ctx.present('A2', replacement)
    expect(replacement.source.consumeForFrame).toHaveBeenCalledTimes(2)
    expect(ctx.receipts()).toEqual(['A0', 'A1'])
  })

  test('recovers the current pipeline after a successful reset and retains the tracker in Canvas', async () => {
    const ctx = await start()
    ctx.pair()
    const connection = await ctx.ready()
    const [pipeline] = ctx.pipelines
    ctx.present('A0', pipeline)
    const staleFrame = ctx.pendingFrame()
    const trackingResets = pipeline.source.resetPresentationTracking.mock.calls.length

    await expect(connection.resetAvatarPlayback(new AbortController().signal)).resolves.toBe(true)
    expect(ctx.video.load).toHaveBeenCalledTimes(1)
    expect(ctx.video.srcObject).toBe(pipeline.source.stream)
    expect(ctx.factory).toHaveBeenCalledTimes(1)
    expect(pipeline.source.resetPresentationTracking).toHaveBeenCalledTimes(trackingResets + 1)
    staleFrame(5, { mediaTime: 0.08, presentedFrames: 2 })
    expect(pipeline.source.consumeForFrame).toHaveBeenCalledTimes(1)

    const play = deferred<void>()
    ctx.video.play.mockReturnValueOnce(play.promise)
    pipeline.fail()
    expect(ctx.video.srcObject).toBe(pipeline.rawStream)
    expect(ctx.video.play).toHaveBeenCalledTimes(2)
    expect(ctx.logged('avatar_track_pipeline_restored reason=track_processor_stream_error')).toBe(true)
    expect(ctx.logged('avatar_track_pipeline_play_result')).toBe(false)
    play.resolve()
    await play.promise
    expect(ctx.logged('avatar_track_pipeline_play_result outcome=fulfilled')).toBe(true)
    expect(ctx.sampleFrame).not.toHaveBeenCalled()
    ctx.present('A1')
    expect(ctx.sampleFrame).toHaveBeenCalledTimes(1)
    expect(pipeline.source.consumeForFrame).toHaveBeenCalledTimes(1)
    expect(ctx.receipts()).toEqual(['A0'])
  })

  test('starts the observer on Canvas when the pipeline fails before canplay', async () => {
    const ctx = await start()
    ctx.pair()
    const [pipeline] = ctx.pipelines
    pipeline.fail()
    expect(ctx.video.srcObject).toBe(pipeline.rawStream)
    const connection = await ctx.ready()
    const metadata = ctx.present('A0')
    ctx.pendingFrame()(5, metadata)
    expect(ctx.createReadback).not.toHaveBeenCalled()
    expect(ctx.sampleFrame).toHaveBeenCalledTimes(1)
    expect(ctx.logged('avatar_readback backend=canvas2d reason=track_processor_unavailable')).toBe(true)
    expect(ctx.logged('avatar_readback_stats turn=A0 generation=1 total_presentations=1 cpu_hits=0 duplicate_presentations=0 canvas_fallbacks=1')).toBe(true)
    connection.stopPlayback()
    expect(ctx.logged('total_presentations=1 cpu_hits=0 duplicate_presentations=1 canvas_fallbacks=1')).toBe(true)
  })

  test('preserves a foreign stream attached by the recovery logger', async () => {
    const ctx = await start()
    ctx.pair()
    await ctx.ready()
    const [pipeline] = ctx.pipelines
    const foreign = new SyntheticAvatarStream([]) as unknown as MediaStream
    ctx.log.mockImplementation((...args) => {
      if (args.includes('avatar_readback backend=canvas2d reason=track_processor_unavailable')) ctx.video.srcObject = foreign
    })
    ctx.attach.mockClear()
    pipeline.fail()
    expect(ctx.attach.mock.calls).toEqual([[foreign]])
    expect(ctx.video.srcObject).toBe(foreign)
    expect(ctx.video.play).not.toHaveBeenCalled()
  })

  test('reports a rejected recovery play on the connection failure promise', async () => {
    const ctx = await start()
    ctx.pair()
    const connection = await ctx.ready()
    const [pipeline] = ctx.pipelines
    const error = new Error('recovery play failed')
    const failure = expect(connection.failure).rejects.toBe(error)
    ctx.video.play.mockRejectedValueOnce(error)
    pipeline.fail()
    expect(ctx.video.srcObject).toBe(pipeline.rawStream)
    await failure
    expect(ctx.logged('avatar_track_pipeline_play_result outcome=rejected')).toBe(true)
  })

  test('ignores a pipeline failure after a foreign stream takes ownership', async () => {
    const ctx = await start()
    ctx.pair()
    const connection = await ctx.ready()
    const foreign = new SyntheticAvatarStream([]) as unknown as MediaStream
    ctx.video.srcObject = foreign
    const attachCount = ctx.attach.mock.calls.length
    ctx.pipelines[0].fail()
    expect(ctx.attach).toHaveBeenCalledTimes(attachCount)
    expect(ctx.video.play).not.toHaveBeenCalled()
    expect(ctx.logged('avatar_track_pipeline_restored')).toBe(false)
    ctx.pipelines[0].retirement.resolve()
    await connection.dispose()
    expect(ctx.video.srcObject).toBe(foreign)
  })

  test('recovery supersedes an in-flight reset of the failed generated stream', async () => {
    const ctx = await start()
    ctx.pair()
    const connection = await ctx.ready()
    const [pipeline] = ctx.pipelines
    const resetPlay = deferred<void>()
    const resetStarted = deferred<void>()
    ctx.video.play.mockImplementationOnce(() => {
      resetStarted.resolve()
      return resetPlay.promise
    })
    const resetting = connection.resetAvatarPlayback(new AbortController().signal)
    await Promise.race([resetStarted.promise, resetting])
    expect(ctx.video.play).toHaveBeenCalledTimes(1)
    pipeline.fail()
    expect(ctx.video.srcObject).toBe(pipeline.rawStream)
    resetPlay.resolve()
    await expect(resetting).resolves.toBe(false)
    expect(ctx.video.srcObject).toBe(pipeline.rawStream)
  })

  test('ignores a stale recovery play rejection after resetting the restored raw stream', async () => {
    const ctx = await start()
    ctx.pair()
    const connection = await ctx.ready()
    const [pipeline] = ctx.pipelines
    const recoveryPlay = deferred<void>()
    ctx.video.play.mockReturnValueOnce(recoveryPlay.promise)
    const onFailure = jest.fn()
    void connection.failure.catch(onFailure)
    pipeline.fail()
    expect(ctx.video.srcObject).toBe(pipeline.rawStream)
    await expect(connection.resetAvatarPlayback(new AbortController().signal)).resolves.toBe(true)
    recoveryPlay.reject(new Error('superseded play'))
    await recoveryPlay.promise.catch(() => {})
    await flushMicrotasks()
    expect(ctx.video.srcObject).toBe(pipeline.rawStream)
    expect(onFailure).not.toHaveBeenCalled()
    expect(ctx.logged('avatar_track_pipeline_play_result outcome=rejected')).toBe(false)
  })

  test.each(['current', 'replaced', 'failed'])('dispose joins retirement of the %s pipeline', async status => {
    const ctx = await start()
    ctx.pair()
    const connection = await ctx.ready()
    const [pipeline] = ctx.pipelines
    if (status === 'replaced') {
      ctx.track(liveAvatarTrack('audio'), [])
      ctx.pipelines[1].retirement.resolve()
    } else if (status === 'failed') {
      pipeline.fail()
    }
    const retired = connection.dispose()
    expect(connection.dispose()).toBe(retired)
    expect(ctx.video.srcObject).toBeNull()
    if (status !== 'failed') expect(pipeline.source.dispose).toHaveBeenCalledTimes(1)
    const settled = jest.fn()
    void Promise.resolve(retired).then(settled)
    await flushMicrotasks()
    expect(settled).not.toHaveBeenCalled()
    pipeline.retirement.resolve()
    await retired
    expect(settled).toHaveBeenCalledTimes(1)
  })
})
