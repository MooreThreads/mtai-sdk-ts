/** @jest-environment jsdom */
import { createDH2DSession } from './sessions'
import { hooks } from '../hooks'
import { PROTOCOL_VERSION } from '../voice/adapter'
import type { AvatarBridge } from '../voice/avatarBridge'
import type { AvatarAttachment, AvatarMediaEvent } from '../voice/avatarMediaHost'

class Socket {
  static instances: Socket[] = []
  readyState = 1; sent: any[] = []; onmessage: any; onclose: any; onerror: any; onopen: any
  constructor(public readonly url = '') { Socket.instances.push(this) }
  send(value: string) { this.sent.push(JSON.parse(value)) }
  message(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }) }
  close() { this.readyState = 3; this.onclose?.() }
}
const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }
function fixture(reconnectInterval?: number) {
  const listeners = new Set<(event: AvatarMediaEvent) => void>()
  const targets: AvatarAttachment[] = [], accept: (() => void)[] = []
  const bridge: AvatarBridge = {
    attach: jest.fn(target => { targets.push(target); return new Promise<void>(resolve => accept.push(resolve)) }),
    stop: jest.fn(async () => {}), dispose: jest.fn(async () => {}), mount: jest.fn(), unmount: jest.fn(),
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  ;(globalThis as any).mtaiAvatar = bridge
  const parent = document.createElement('div'); document.body.appendChild(parent)
  const session = createDH2DSession(parent, { videoId: 'avatar', audioInput: false, reconnectInterval })
  const frame = (sequence: bigint, turnId = 'A0') => { for (const listener of listeners) listener({ type: 'frameApplied', generation: targets[targets.length - 1].generation, sequence, turnId, audioActive: true }) }
  async function connected() {
    await flush(); const ws = Socket.instances[Socket.instances.length - 1]
    ws.message({ type: 'dh_2d_session_ready', session_id: 'canonical' }); await flush()
    expect(ws.sent).toEqual([]); accept.shift()!(); await flush()
    expect(ws.sent[0].type).toBe('session.start')
    ws.message({ type: 'session.state', session_id: 'avatar-channel-session', protocol_version: PROTOCOL_VERSION, state: 'connected' }); await flush()
    return ws
  }
  return { session, parent, bridge, connected, frame, targets, accept, listeners }
}
let before: typeof hooks.dh2d.beforeConnectingSession
beforeEach(() => {
  Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, value: require('node:crypto').randomUUID })
  jest.useFakeTimers(); Socket.instances = []
  ;(globalThis as any).WebSocket = Socket
  before = hooks.dh2d.beforeConnectingSession; hooks.dh2d.beforeConnectingSession = async () => {}
})
afterEach(() => { hooks.dh2d.beforeConnectingSession = before; delete (globalThis as any).mtaiAvatar; jest.clearAllTimers(); jest.useRealTimers(); document.body.innerHTML = '' })

test('public facade waits actual attachment, independently exposes conversation/media status, and has no login dependency', async () => {
  const f = fixture(), statuses: string[] = [], media: string[] = []
  f.session.on('statuschange', value => statuses.push(value)); f.session.on('mediaStatus', value => media.push(value))
  await f.connected(); expect(f.session.sessionId).toBe('canonical'); expect(f.session.status).toBe('connected'); expect(f.session.mediaStatus).toBe('loading')
  f.frame(1n); expect(f.session.mediaStatus).toBe('ready'); expect(statuses).toEqual(['connected']); expect(media).toEqual(['loading', 'ready'])
  await f.session.close(); expect(f.bridge.stop).toHaveBeenCalledWith(expect.objectContaining({ reason: 'detach' })); expect(f.bridge.dispose).not.toHaveBeenCalled()
})
test('view remount preserves conversation, QR hierarchy, native audio owner and control traffic', async () => {
  const f = fixture(); const ws = await f.connected(); f.frame(1n)
  const qrContainer = f.parent.querySelector('#mt_dh2d_container')!
  f.session.mountAvatar('#one'); f.session.unmountAvatar(); f.session.mountAvatar('#two')
  expect(f.parent.querySelector('#mt_dh2d_container')).toBe(qrContainer); expect(f.bridge.attach).toHaveBeenCalledTimes(1)
  await f.session.send({ type: 'wakeup', text: 'hello' }); expect(ws.sent.some(message => message.type === 'conversation.start')).toBe(true)
  expect(ws.readyState).toBe(1); await f.session.close()
})
test('hardware-gated media failure retains conversation and explicit attachment retry uses a fresh identity', async () => {
  const f = fixture(); const ws = await f.connected(); const original = f.targets[0]
  for (const listener of f.listeners) listener({ type: 'failed', generation: original.generation, error: Error('avatar WebGL context lost') })
  await flush()
  expect(f.session.mediaStatus).toBe('failed'); expect(f.session.status).toBe('connected'); expect(ws.readyState).toBe(1)
  expect(Socket.instances).toHaveLength(1)
  const attaching = f.session.attachMedia(); await flush(); expect(f.targets[1].generation).not.toBe(original.generation); f.accept.shift()!(); await attaching
  expect(ws.sent.filter(message => message.type === 'session.start')).toHaveLength(1); await f.session.close()
})
test('empty explicit stop falls back to the observed turn exactly once and normal A->B remains applied-frame driven', async () => {
  const f = fixture(); const ws = await f.connected(); f.frame(1n)
  ws.message({ type: 'playback.stop', turn_id: '', session_id: 'avatar-channel-session' }); ws.message({ type: 'playback.stop', turn_id: '' })
  expect(ws.sent.filter(message => message.type === 'playback.ended').map(message => message.turn_id)).toEqual(['A0'])
  expect(f.bridge.stop).toHaveBeenCalledWith(expect.objectContaining({ turnId: 'A0', reason: 'interrupt' }))
  f.frame(2n, 'B1'); f.frame(3n, 'C2')
  expect(ws.sent.filter(message => message.type === 'playback.ended').map(message => message.turn_id)).toEqual(['A0', 'B1']); await f.session.close()
})
test('initial media failure and the existing timeout/retry preserve the session-owned QR root', async () => {
  const f = fixture();await flush();const first=Socket.instances[0]
  first.message({type:'dh_2d_session_ready',session_id:'canonical'});await flush()
  const qr=f.parent.querySelector('#mt_dh2d_container')!.firstElementChild
  expect(qr).not.toBeNull()
  for(const listener of f.listeners)listener({type:'failed',generation:f.targets[0].generation,error:Error('graphics failed')})
  expect(f.session.mediaStatus).toBe('failed')
  await jest.advanceTimersByTimeAsync(60000);f.accept.shift()!();await flush();await jest.advanceTimersByTimeAsync(2000);await flush()
  expect(Socket.instances).toHaveLength(2);expect(f.parent.querySelector('#mt_dh2d_container')!.firstElementChild).toBe(qr)
  const next=Socket.instances[1];next.message({type:'dh_2d_session_ready',session_id:'replacement'});await flush();f.accept.shift()!();await flush()
  next.message({type:'session.state',session_id:'avatar-channel-session',protocol_version:PROTOCOL_VERSION,state:'connected'});await flush()
  expect(f.session.status).toBe('connected');expect(f.parent.querySelector('#mt_dh2d_container')!.firstElementChild).toBe(qr)
  await f.session.close();expect(f.parent.querySelector('#mt_dh2d_container')).toBeNull()
})

test('terminal protocol rejection fences future sends rather than buffering undeliverable commands', async () => {
 const f=fixture();await flush();const ws=Socket.instances[0]
 ws.message({type:'unexpected-setup'});await flush();expect(f.session.status).toBe('failed')
 await expect(f.session.send({type:'wakeup',text:'must not queue'})).rejects.toThrow('session is closed');await f.session.close()
})

test.each(['socket loss', 'scheduled reconnect'])('%s buffers commands while retirement is pending and delivers once on replacement', async reason => {
  const f = fixture(reason === 'scheduled reconnect' ? 20 * 60 * 1000 : undefined); const first = await f.connected()
  let release!: () => void
  const retiring = new Promise<void>(resolve => { release = resolve })
  ;(f.bridge.stop as jest.Mock).mockImplementationOnce(() => retiring)
  if (reason === 'socket loss') { first.close(); await flush() }
  else await jest.advanceTimersByTimeAsync(20 * 60 * 1000)
  expect(f.session.status).toBe('reconnecting')
  expect(Socket.instances).toHaveLength(1)
  const submission = f.session.send({ type: 'input', text: 'queued during retirement' })
  expect(first.sent.filter(message => message.type === 'text.input')).toEqual([])
  release(); await flush()
  expect(Socket.instances).toHaveLength(2)
  const replacement = await f.connected()
  await submission
  expect(replacement.sent.filter(message => message.type === 'text.input').map(message => message.text)).toEqual(['queued during retirement'])
  expect(first.sent.filter(message => message.type === 'text.input')).toEqual([])
  await f.session.close()
})

test('explicitly scheduled idle reconnect retains its interval and rejects callbacks from the retired attempt', async () => {
  const f = fixture(20 * 60 * 1000); const ws = await f.connected(); const stale = ws.onmessage
  await jest.advanceTimersByTimeAsync(20 * 60 * 1000); await flush()
  expect(f.session.status).toBe('reconnecting'); expect(Socket.instances).toHaveLength(2); expect(ws.readyState).toBe(3)
  const messages: unknown[] = []; f.session.on('message', value => messages.push(value)); stale({ data: JSON.stringify({ type: 'asr.final', text: 'stale' }) }); expect(messages).toEqual([])
  await f.session.close()
})

test('a text acknowledgement timeout reconnects the session instead of terminating it', async () => {
  const f = fixture()
  const ws = await f.connected()
  ws.message({ type: 'session.state', session_id: 'avatar-channel-session', protocol_version: PROTOCOL_VERSION,
    state: 'connected', service_snapshot: 'v1', state_epoch: 'epoch-1', generation: 1 })
  await flush()
  ws.message({ type: 'session.snapshot', session_id: 'avatar-channel-session', state_epoch: 'epoch-1', revision: 0,
    state: {
      conversation: { state: 'ended', phase: 'idle' },
      audio_input: { source: 'xunfei', status: 'ready', source_revision: 1, capture_turn_id: null },
      service: { status: 'ready' },
    } })
  await flush()
  const submission = f.session.send({ type: 'input', text: 'hello' })
  expect(ws.sent.filter(message => message.type === 'text.input')).toHaveLength(1)
  const submissionRejected = expect(submission).rejects.toThrow('Text input acknowledgement timed out.')
  await jest.advanceTimersByTimeAsync(10_000)
  await flush()
  await submissionRejected
  expect(f.session.status).toBe('reconnecting')
  expect(Socket.instances).toHaveLength(2)
  expect(ws.readyState).toBe(3)
  await f.session.close()
})

test('session overlay container layers above sibling Avatar without blocking clicks while keeping binding UI interactive', async () => {
  const f = fixture()
  await f.connected()
  const overlay = f.parent.querySelector('#mt_dh2d_container') as HTMLElement
  const bindingUi = overlay.querySelector('[data-binding-ui]') as HTMLElement
  expect(overlay).not.toBeNull()
  expect(bindingUi).not.toBeNull()
  expect(Number(overlay.style.zIndex)).toBeGreaterThan(0)
  expect(overlay.style.pointerEvents).toBe('none')
  expect(bindingUi.style.pointerEvents).toBe('auto')
  await f.session.close()
})

test('passive media failure displays the unified service-outage badge without a retry button and clears on recovery', async () => {
  const f = fixture()
  const ws = await f.connected()
  f.frame(1n)
  const original = f.targets[0]
  for (const listener of f.listeners) listener({ type: 'failed', generation: original.generation, error: Error('avatar WebGL context lost') })
  expect(f.session.mediaStatus).toBe('failed')
  const badge = f.parent.querySelector('[data-mtai-player-error]')
  expect(badge).not.toBeNull()
  expect(badge?.getAttribute('role')).toBe('status')
  expect(badge?.textContent).toContain('服务暂不可用，正在加紧修复')
  expect(badge?.querySelector('button')).toBeNull()

  for (const listener of f.listeners) listener({ type: 'contextRestored', generation: original.generation })
  await flush()
  expect(f.targets).toHaveLength(2)
  expect(f.targets[1].generation).not.toBe(original.generation)
  expect(f.session.mediaStatus).toBe('loading')
  expect(f.parent.querySelector('[data-mtai-player-error]')).toBeNull()
  f.accept.shift()!()
  await flush()
  f.frame(1n)
  expect(f.session.mediaStatus).toBe('ready')
  expect(ws.sent.filter(message => message.type === 'session.start')).toHaveLength(1)
  expect(ws.readyState).toBe(1)
  await f.session.close()
})

test('network_notice snapshots render wifi_unstable and network_switching in the same badge UI and clear on recovery', async () => {
  const f = fixture()
  const ws = await f.connected()
  expect(ws.url).toContain('service_snapshot=v1')
  expect(ws.url).toContain('network_notice=v1')
  ws.message({
    type: 'session.state', session_id: 'avatar-channel-session', protocol_version: PROTOCOL_VERSION,
    state: 'connected', service_snapshot: 'v1', state_epoch: 'epoch-net', generation: 1,
  })
  await flush()
  ws.message({
    type: 'session.snapshot', session_id: 'avatar-channel-session', state_epoch: 'epoch-net', revision: 1,
    state: {
      conversation: { state: 'ended', phase: 'idle' },
      audio_input: { source: 'xunfei', status: 'ready', source_revision: 1, capture_turn_id: null },
      service: { status: 'connecting' },
      network_warning: 'wifi_unstable',
    },
  })
  await flush()
  // Suppress wifi_unstable while connecting; render only once service is ready.
  expect(f.parent.querySelector('[data-mtai-player-error]')).toBeNull()

  ws.message({
    type: 'session.snapshot', session_id: 'avatar-channel-session', state_epoch: 'epoch-net', revision: 2,
    state: {
      conversation: { state: 'ended', phase: 'idle' },
      audio_input: { source: 'xunfei', status: 'ready', source_revision: 1, capture_turn_id: null },
      service: { status: 'ready' },
      network_warning: 'wifi_unstable',
    },
  })
  await flush()
  const warnBadge = f.parent.querySelector('[data-mtai-player-error]')
  expect(warnBadge?.textContent).toContain('网络信号不稳定，建议连接有线网络')
  // Ready + wifi_unstable keeps text submissions working.
  const sending = f.session.send({ type: 'input', text: 'still works' })
  const sentFrame = ws.sent.find(message => message.type === 'text.input')
  expect(sentFrame).toBeDefined()
  ws.message({ type: 'text.accepted', session_id: 'avatar-channel-session', request_id: sentFrame.request_id, turn_id: 'T1' })
  await sending

  ws.message({
    type: 'session.snapshot', session_id: 'avatar-channel-session', state_epoch: 'epoch-net', revision: 3,
    state: {
      conversation: { state: 'ended', phase: 'idle' },
      audio_input: { source: 'xunfei', status: 'ready', source_revision: 1, capture_turn_id: null },
      service: { status: 'unavailable', reason: 'network_switching' },
    },
  })
  await flush()
  const switchBadge = f.parent.querySelector('[data-mtai-player-error]')
  expect(switchBadge?.textContent).toContain('网络波动，正在切换更稳定的网络')

  ws.message({
    type: 'session.snapshot', session_id: 'avatar-channel-session', state_epoch: 'epoch-net', revision: 4,
    state: {
      conversation: { state: 'ended', phase: 'idle' },
      audio_input: { source: 'xunfei', status: 'ready', source_revision: 1, capture_turn_id: null },
      service: { status: 'ready' },
    },
  })
  await flush()
  expect(f.parent.querySelector('[data-mtai-player-error]')).toBeNull()
  await f.session.close()
})

test.each([
  ['pipewire output failure', (f: ReturnType<typeof fixture>, generation: string) => {
    for (const listener of f.listeners) listener({ type: 'failed', generation, error: Error('PipeWire output failed: EIO') })
  }],
  ['shared-texture timeout', (f: ReturnType<typeof fixture>, generation: string) => {
    for (const listener of f.listeners) listener({ type: 'failed', generation, error: Error('transfer shared texture timed out after 1000ms, ensure you have registered receiver at renderer process.') })
  }],
  ['producer disconnect', (f: ReturnType<typeof fixture>, generation: string) => {
    for (const listener of f.listeners) listener({ type: 'failed', generation, error: Error('producer disconnected before EOS') })
  }],
  ['sequence gap', (f: ReturnType<typeof fixture>) => {
    f.frame(3n)
  }],
])('post-handshake media failure (%s) reconnects cleanly with a fresh DH2D session and preserves QR root', async (_label, trigger) => {
  const f = fixture()
  const first = await f.connected()
  f.frame(1n)
  const qr = f.parent.querySelector('#mt_dh2d_container')!.firstElementChild
  expect(qr).not.toBeNull()
  const original = f.targets[0]

  trigger(f, original.generation)
  await flush()

  expect(first.readyState).toBe(3)
  expect(f.bridge.stop).toHaveBeenCalledWith({ generation: original.generation, reason: 'detach' })
  expect(f.session.status).toBe('reconnecting')
  expect(f.session.mediaStatus).toBe('loading')
  expect(f.parent.querySelector('[data-mtai-player-error]')).toBeNull()
  expect(Socket.instances).toHaveLength(2)

  const replacement = Socket.instances[1]
  replacement.message({ type: 'dh_2d_session_ready', session_id: 'replacement' })
  await flush()
  expect(f.targets).toHaveLength(2)
  expect(f.targets[1].dh2dSessionId).toBe('replacement')
  expect(f.targets[1].generation).not.toBe(original.generation)
  f.accept.shift()!()
  await flush()
  replacement.message({ type: 'session.state', session_id: 'avatar-channel-session', protocol_version: PROTOCOL_VERSION, state: 'connected' })
  await flush()
  f.frame(1n)
  expect(f.session.status).toBe('connected')
  expect(f.session.mediaStatus).toBe('ready')
  expect(f.session.sessionId).toBe('replacement')
  expect(f.parent.querySelector('#mt_dh2d_container')!.firstElementChild).toBe(qr)
  await f.session.close()
})

test.each([
  'avatar WebGL context lost',
  'avatar renderer retired',
])('passive media failure (%s) retains the open conversation socket without reconnecting', async message => {
  const f = fixture()
  const ws = await f.connected()
  f.frame(1n)
  for (const listener of f.listeners) listener({ type: 'failed', generation: f.targets[0].generation, error: Error(message) })
  await flush()
  expect(f.session.status).toBe('connected')
  expect(f.session.mediaStatus).toBe('failed')
  expect(ws.readyState).toBe(1)
  expect(Socket.instances).toHaveLength(1)
  await f.session.close()
})

test('reconnect retries after transient frontend attachment failed error while dh_player is restarting', async () => {
  const f = fixture()
  const statuses: string[] = []
  f.session.on('statuschange', value => statuses.push(value))
  const first = await f.connected()
  f.frame(1n)
  const original = f.targets[0]

  for (const listener of f.listeners) listener({ type: 'failed', generation: original.generation, error: Error('producer disconnected before EOS') })
  await flush()
  expect(first.readyState).toBe(3)
  expect(f.session.status).toBe('reconnecting')
  expect(Socket.instances).toHaveLength(2)

  // Simulate mt-cortex returning transient startup error while dh_player is still exiting.
  const transient = Socket.instances[1]
  transient.message({ type: 'error', message: 'frontend attachment failed' })
  await flush()
  expect(statuses).not.toContain('failed')
  expect(f.session.status).toBe('reconnecting')
  expect(Socket.instances).toHaveLength(2)

  // Existing 2s retry delay in connectVoiceClient opens a fresh attempt and recovers.
  await jest.advanceTimersByTimeAsync(2000)
  await flush()
  expect(Socket.instances).toHaveLength(3)
  const recovered = Socket.instances[2]
  recovered.message({ type: 'dh_2d_session_ready', session_id: 'restarted-dh2d' })
  await flush()
  f.accept.shift()!()
  await flush()
  recovered.message({ type: 'session.state', session_id: 'avatar-channel-session', protocol_version: PROTOCOL_VERSION, state: 'connected' })
  await flush()
  f.frame(1n)
  expect(f.session.status).toBe('connected')
  expect(f.session.mediaStatus).toBe('ready')
  expect(f.session.sessionId).toBe('restarted-dh2d')
  expect(statuses).not.toContain('failed')
  await f.session.close()
})

test('pipewire-output reconnect clears failed pre-handshake badge while PipeWire restarts and recovers on retry', async () => {
  const f = fixture()
  const first = await f.connected()
  f.frame(1n)
  const original = f.targets[0]

  ;(f.bridge.attach as jest.Mock).mockImplementationOnce(target => {
    f.targets.push(target)
    return Promise.reject(new Error('PipeWire output allocation failed'))
  })

  for (const listener of f.listeners) listener({ type: 'failed', generation: original.generation, error: Error('PipeWire output failed: EIO') })
  await flush()
  expect(first.readyState).toBe(3)
  expect(f.session.status).toBe('reconnecting')
  expect(Socket.instances).toHaveLength(2)

  // First reconnect attempt hits PipeWire still restarting: attach rejects.
  const retrying = Socket.instances[1]
  retrying.message({ type: 'dh_2d_session_ready', session_id: 'restarting-pw' })
  await flush()
  expect(retrying.readyState).toBe(3)
  expect(f.session.status).toBe('reconnecting')
  expect(f.session.mediaStatus).toBe('loading')
  expect(f.parent.querySelector('[data-mtai-player-error]')).toBeNull()

  // Existing 2s retry delay opens the next attempt once PipeWire is back.
  await jest.advanceTimersByTimeAsync(2000)
  await flush()
  expect(Socket.instances).toHaveLength(3)
  const recovered = Socket.instances[2]
  recovered.message({ type: 'dh_2d_session_ready', session_id: 'recovered-pw' })
  await flush()
  f.accept.shift()!()
  await flush()
  recovered.message({ type: 'session.state', session_id: 'avatar-channel-session', protocol_version: PROTOCOL_VERSION, state: 'connected' })
  await flush()
  f.frame(1n)
  expect(f.session.status).toBe('connected')
  expect(f.session.mediaStatus).toBe('ready')
  expect(f.session.sessionId).toBe('recovered-pw')
  expect(f.parent.querySelector('[data-mtai-player-error]')).toBeNull()
  await f.session.close()
})
