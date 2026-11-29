import { createAvatarPlayback, AvatarFrameContext } from './avatarMedia'
import { AvatarStripeReadback, StripePixels, StripeReadbackSample } from './avatarStripeReadback'
import { crc16 } from './turnStripe'

function pixels(token: string, width = 64): StripePixels {
  const bytes = [2, 1, token.charCodeAt(0), token.charCodeAt(1)]
  const crc = crc16(Uint8Array.from(bytes)); bytes.push(crc >> 8, crc & 255)
  const data = new Uint8Array(width * 12 * 4)
  for (let y = 0; y < 12; y++) for (let x = 0; x < width; x++) {
    const bit = Math.floor(y / 4) * 16 + Math.floor((x % 64) / 4)
    const value = bytes[bit >> 3] & (1 << (7 - bit % 8)) ? 235 : 16
    const i = (y * width + x) * 4
    data[i] = data[i + 1] = data[i + 2] = value; data[i + 3] = 255
  }
  return { data, width, height: 12 }
}
function scheduler<T extends (...args: any[]) => void>() {
  let callback: T | undefined
  const history: T[] = []
  return {
    request(fn: T) { callback = fn; history.push(fn); return () => { if (callback === fn) callback = undefined } },
    emit(...args: Parameters<T>) { const fn = callback; callback = undefined; fn?.(...args) },
    late(index: number, ...args: Parameters<T>) { history[index]?.(...args) },
  }
}
/** Deterministic component fixture: readiness, loss and captured pixels are test inputs. */
class Reader implements AvatarStripeReadback<AvatarFrameContext> {
  image = pixels('A0')
  ready = false
  readySequences = new Set<number>()
  lost = false
  disposed = false
  prepared: StripePixels | undefined
  queue: { image: StripePixels, context: AvatarFrameContext }[] = []
  prepare() { if (this.lost) throw Error('context_lost'); this.prepared = this.image; return true }
  submit(context: AvatarFrameContext) { if (this.queue.length === 2) throw Error('overflow'); this.queue.push({ image: this.prepared!, context }) }
  take(blocking: boolean): StripeReadbackSample<AvatarFrameContext> | null {
    if (this.lost) throw Error('context_lost')
    if (!this.queue.length) return null
    if (!blocking && !this.ready && !this.readySequences.has(this.queue[0].context.sequence)) return null
    const item = this.queue.shift()
    return item ? { ...item, timing: { import_start_ms: 1, import_end_ms: 2, submission_start_ms: 1, submission_end_ms: 3,
      ready_observed_ms: blocking ? null : 4, copy_start_ms: 4, copy_end_ms: 5, synchronous_drain: blocking } } : null
  }
  retireReady() { const out: StripeReadbackSample<AvatarFrameContext>[] = []; while (this.queue.length) { const item = this.take(false); if (!item) break; out.push(item) } return out }
  retireOldestBlocking() { return this.take(true) }
  get pending() { return this.queue.length }
  dispose() { this.disposed = true; this.queue = [] }
}
function fixture(onObserved?: (id: string) => void) {
  const video = scheduler<(now?: number, metadata?: Partial<VideoFrameCallbackMetadata>) => void>()
  const animation = scheduler<() => void>()
  const readers: Reader[] = [], seen: string[] = [], ended: string[] = [], logs: string[] = [], changed: string[] = []
  let fallback = pixels('C2')
  const playback = createAvatarPlayback({ requestFrame: video.request, requestRetirement: animation.request,
    sampleFrame: () => fallback as ImageData,
    createReadback: () => { const reader = new Reader(); readers.push(reader); return reader },
    onTurnObserved: id => { seen.push(id); onObserved?.(id) }, onPlaybackEnded: id => ended.push(id),
    onTurnChanged: id => changed.push(id),
    logger: { log: (line: string) => logs.push(line), error: () => undefined } as any })
  playback.start()
  return { video, animation, readers, seen, ended, logs, changed, playback, setFallback: (image: StripePixels) => { fallback = image } }
}

test('last submitted frame retires on animation without a future video callback', () => {
  const f = fixture()
  f.video.emit(10, { rtpTimestamp: 20 })
  f.animation.emit()
  expect(f.seen).toEqual([])
  f.readers[0].ready = true
  f.animation.emit()
  expect(f.seen).toEqual(['A0'])
  f.playback.stop()
})

test('two busy slots synchronously retire oldest and retain incoming new turn', () => {
  const f = fixture(), r = f.readers[0]
  f.video.emit()
  r.image = pixels('B1'); f.video.emit()
  r.image = pixels('C2'); f.video.emit()
  expect(f.seen).toEqual(['A0'])
  r.ready = true; f.animation.emit()
  expect(f.seen).toEqual(['A0', 'B1', 'C2'])
  expect(f.ended).toEqual(['A0', 'B1'])
  expect(f.logs.some(line => line.startsWith('avatar_readback_saturation count=1 '))).toBe(true)
  f.playback.stop()
})

test('targeted accepted end preserves pending new turns and rejects retired evidence', () => {
  const f = fixture(), r = f.readers[0]
  f.video.emit()
  r.image = pixels('B1'); f.video.emit()
  f.playback.notifyMediaEnded('A0', true)
  r.ready = true; f.animation.emit()
  expect(f.ended).toEqual(['A0'])
  expect(f.seen).toEqual(['B1'])
  r.image = pixels('A0'); f.video.emit(); f.animation.emit()
  r.image = pixels('C2'); f.video.emit(); f.animation.emit()
  expect(f.seen).toEqual(['B1', 'C2'])
  expect(f.ended).toEqual(['A0', 'B1'])
  f.playback.stop()
})

test('untargeted end retires observed current only, not an unknown pending turn', () => {
  const f = fixture(), r = f.readers[0]
  f.video.emit(); f.playback.notifyMediaEnded()
  r.ready = true; f.animation.emit()
  expect(f.seen).toEqual(['A0'])
  r.ready = false; r.image = pixels('B1'); f.video.emit()
  f.playback.notifyMediaEnded()
  r.ready = true; f.animation.emit()
  expect(f.ended).toEqual(['A0'])
  expect(f.seen).toEqual(['A0', 'B1'])
  f.playback.stop()
})

test('loss discards old backend samples but retains retirement across Canvas2D fallback', () => {
  const f = fixture(), r = f.readers[0]
  f.video.emit(); r.ready = true; f.animation.emit()
  f.playback.notifyMediaEnded('A0')
  r.ready = false; r.image = pixels('B1'); f.video.emit()
  r.lost = true; f.animation.emit()
  f.setFallback(pixels('A0')); f.video.emit()
  f.setFallback(pixels('C2')); f.video.emit()
  expect(f.seen).toEqual(['A0', 'C2'])
  expect(f.ended).toEqual(['A0'])
  f.playback.stop()
})

test('restart fences queued animation and video callbacks from the old generation', () => {
  const f = fixture()
  f.video.emit(); f.playback.stop(); f.playback.start()
  const r = f.readers[1]; r.image = pixels('B1'); r.ready = true
  f.video.late(1)
  f.animation.late(0)
  expect(f.seen).toEqual([])
  f.video.emit(); f.animation.emit()
  expect(f.seen).toEqual(['B1'])
  f.playback.stop()
})

test('submitted metadata is immutable and pending dimensions survive resize', async () => {
  const f = fixture(), r = f.readers[0]
  const metadata = { rtpTimestamp: 31, presentationTime: 20 }
  f.video.emit(40, metadata)
  metadata.rtpTimestamp = 99; metadata.presentationTime = 90
  r.image = pixels('B1', 128); f.video.emit(50, metadata)
  r.ready = true; f.animation.emit(); await Promise.resolve()
  expect(f.seen).toEqual(['A0', 'B1'])
  const lines = f.logs.filter(line => line.startsWith('avatar_turn_observed '))
  const first = JSON.parse(lines[0].split(' frame_timing=')[1].split(' observation_timing=')[0])
  expect(first.rtp_timestamp).toBe(31)
  expect(first.presentation_time_ms).toBe(20)
  expect(first.callback_now_ms).toBe(40)
  f.playback.stop()
})

test('later-ready sample cannot overtake the oldest unready sample', () => {
  const f = fixture(), r = f.readers[0]
  f.video.emit()
  r.image = pixels('B1'); f.video.emit()
  r.readySequences.add(2); f.animation.emit()
  expect(f.seen).toEqual([])
  r.readySequences.add(1); f.animation.emit()
  expect(f.seen).toEqual(['A0', 'B1'])
  expect(f.ended).toEqual(['A0'])
  f.playback.stop()
})

test.each(['saturation', 'batch'])('listener restart during %s fences remaining/prepared samples and old hooks', async mode => {
  let restarted = false
  let f: ReturnType<typeof fixture>
  f = fixture(id => {
    if (id === 'A0' && !restarted) {
      restarted = true
      f.playback.stop(); f.playback.start()
    }
  })
  const old = f.readers[0]
  f.video.emit(); old.image = pixels('B1'); f.video.emit()
  if (mode === 'saturation') { old.image = pixels('C2'); f.video.emit() }
  else { old.ready = true; f.animation.emit() }
  await Promise.resolve()
  expect(f.seen).toEqual(['A0'])
  expect(f.changed).toEqual([])
  // An already-queued old scheduling callback cannot consume new-generation work.
  const current = f.readers[1]; current.image = pixels('D3'); current.ready = true
  f.animation.late(0)
  f.video.emit(); f.animation.emit(); await Promise.resolve()
  expect(f.seen).toEqual(['A0', 'D3'])
  expect(f.changed).toEqual(['D3'])
  expect(f.ended).toEqual([])
  f.playback.stop()
})

test('two-ready-sample diagnostics separate CPU decode from batching/listener elapsed time', () => {
  let clock = 100
  const now = jest.spyOn(performance, 'now').mockImplementation(() => clock++)
  let f: ReturnType<typeof fixture> | undefined
  try {
    f = fixture(() => { clock += 100 })
    const r = f.readers[0]
    f.video.emit(); r.image = pixels('B1'); f.video.emit()
    r.ready = true; f.animation.emit()
    const lines = f.logs.filter(line => line.startsWith('avatar_turn_observed '))
    expect(lines).toHaveLength(2)
    for (const line of lines) {
      const decode = JSON.parse(line.split(' readback_timing=')[1])
      const elapsed = JSON.parse(line.split(' observation_timing=')[1].split(' readback_timing=')[0])
      expect(decode.decode_end_ms - decode.decode_start_ms).toBe(1)
      expect(elapsed.sampling_to_decoding_ms).toBeGreaterThan(1)
      expect(decode.decode_start_ms).toBeGreaterThan(decode.copy_end_ms)
    }
    expect(f.seen).toEqual(['A0', 'B1'])
  } finally { f?.playback.stop(); now.mockRestore() }
})

test('startup capability failure retains synchronous fallback API', () => {
  const video = scheduler<() => void>(), seen: string[] = []
  const playback = createAvatarPlayback({ requestFrame: video.request, requestRetirement: () => () => undefined,
    createReadback: () => null, sampleFrame: () => pixels('A0') as ImageData,
    onTurnObserved: id => seen.push(id), onPlaybackEnded: () => undefined })
  playback.start(); video.emit()
  expect(seen).toEqual(['A0'])
  playback.stop()
})

import { AvatarPlaybackOptions, createAvatarFrameSampler } from './avatarMedia'

type TrackSource = NonNullable<AvatarPlaybackOptions['trackStripeSource']>
type TrackOutcome = ReturnType<TrackSource['consumeForFrame']>

function trackHit(turnId: string, rawAudioActive = true): Extract<TrackOutcome, { kind: 'hit' }> {
  return {
    kind: 'hit',
    sample: {
      packet: { turnId, rawAudioActive }, tokens: [turnId], failures: 0,
      width: 64, height: 12, tagUs: 100001,
      copyStartMs: 87, copyEndMs: 89, predecodeStartMs: 90, predecodeEndMs: 93,
    },
  }
}

function trackFixture(overrides: Partial<Pick<AvatarPlaybackOptions, 'onPlaybackEnded' | 'onTurnObserved'>> = {}) {
  const video = scheduler<Parameters<AvatarPlaybackOptions['requestFrame']>[0]>()
  const animation = scheduler<() => void>()
  const source = {
    stream: {} as MediaStream,
    active: true,
    retired: Promise.resolve(),
    stats: {
      hits: 0, duplicateHits: 0, misses: 0, startupMisses: 0, invalidTimestampMisses: 0,
      prunedSkipped: 0, evictions: 0, unsupportedFrames: 0, extractionFailures: 0, untaggedFrames: 0,
    },
    setObserving: jest.fn(),
    resetPresentationTracking: jest.fn(),
    consumeForFrame: jest.fn<TrackOutcome, Parameters<TrackSource['consumeForFrame']>>()
      .mockReturnValue({ kind: 'miss', reason: 'not_found' }),
    dispose: jest.fn(),
  } satisfies TrackSource
  const createReadback = jest.fn(() => new Reader())
  const ownsVideo = jest.fn(() => true)
  const sampleFrame = jest.fn((): ImageData | null => pixels('C2') as ImageData)
  const onTurnObserved = jest.fn(overrides.onTurnObserved ?? (() => undefined))
  const onPlaybackEnded = jest.fn(overrides.onPlaybackEnded ?? (() => undefined))
  const onTurnChanged = jest.fn()
  const logs: string[] = []
  const playback = createAvatarPlayback({
    requestFrame: video.request, requestRetirement: animation.request,
    trackStripeSource: source, ownsVideo, sampleFrame, createReadback,
    onTurnObserved, onPlaybackEnded, onTurnChanged,
    logger: { log: line => logs.push(line), debug: jest.fn(), warn: jest.fn(), error: jest.fn(), push: jest.fn() },
  })
  playback.start()
  const emit = (presentedFrames: number) => video.emit(95, { presentedFrames, mediaTime: 0.100001 })
  return { video, emit, source, createReadback, ownsVideo, sampleFrame, onTurnObserved, onPlaybackEnded, onTurnChanged, logs, playback }
}

function trackTiming(line: string, field: string): unknown {
  return JSON.parse(line.split(` ${field}=`)[1].split(' ')[0])
}

function expectTrackCounters(line: string | undefined, expected: Record<string, number>) {
  expect(line).toBeDefined()
  for (const [field, value] of Object.entries(expected)) {
    expect(line?.split(' ')).toContain(`${field}=${value}`)
  }
}

test('track processor delivers decoded hits, raw audio onset, and signed frame timing without WebGL2', async () => {
  let clock = 100
  const now = jest.spyOn(performance, 'now').mockImplementation(() => clock)
  const f = trackFixture()
  try {
    f.source.consumeForFrame.mockImplementationOnce(() => {
      clock = 102
      return trackHit('A0', false)
    })
    f.video.emit(95, {
      mediaTime: 0.100001, presentedFrames: 7, rtpTimestamp: 1234,
      receiveTime: 80, presentationTime: 96, expectedDisplayTime: 98, processingDuration: 0.002,
    })
    expect(f.source.consumeForFrame).toHaveBeenCalledWith(0.100001, { presentedFrames: 7, rtpTimestamp: 1234 })
    expect(f.onTurnObserved.mock.calls).toEqual([['A0']])
    expect(f.onTurnChanged).not.toHaveBeenCalled()
    expect(f.logs.some(line => line.startsWith('avatar_response_started '))).toBe(false)
    const observed = f.logs.find(line => line.startsWith('avatar_turn_observed turn=A0 '))!
    expect(trackTiming(observed, 'frame_timing')).toEqual({
      callback_now_ms: 95, receive_time_ms: 80, presentation_time_ms: 96, expected_display_time_ms: 98,
      processing_duration_ms: 2, presented_frames: 7, rtp_timestamp: 1234, time_origin_ms: performance.timeOrigin,
      receive_to_presentation_ms: 16, presentation_to_callback_ms: -1,
    })
    expect(trackTiming(observed, 'observation_timing')).toEqual({
      callback_entry_ms: 100, sampling_end_ms: 89, decoding_end_ms: 93,
      callback_to_sampling_ms: -11, sampling_to_decoding_ms: 4, callback_to_decoding_ms: -7,
    })
    expect(trackTiming(observed, 'readback_timing')).toMatchObject({
      backend: 'track_processor', sequence: 1, generation: 1, tag_us: 100001,
      copy_start_ms: 87, copy_end_ms: 89, predecode_start_ms: 90, predecode_end_ms: 93,
      delivery_ms: 102, predecode_to_callback_ms: 7, callback_to_delivery_ms: 2,
    })
    await Promise.resolve()
    expect(f.onTurnChanged).toHaveBeenCalledWith('A0', {
      rtpTimestamp: 1234, callbackNowMs: 95, performanceOriginMs: performance.timeOrigin,
    })

    const invalid = trackHit('A0')
    invalid.sample = { ...invalid.sample, packet: null, tokens: [], failures: 1 }
    f.source.consumeForFrame.mockReturnValueOnce(trackHit('A0')).mockReturnValueOnce(trackHit('A0')).mockReturnValueOnce(invalid)
    f.emit(8)
    f.emit(9)
    f.emit(10)
    expect(f.onTurnObserved.mock.calls).toEqual([['A0'], ['A0'], ['A0']])
    const starts = f.logs.filter(line => line.startsWith('avatar_response_started '))
    expect(starts).toHaveLength(1)
    expect(starts[0]).toContain('turn=A0 stripe_version=2 raw_active=1')
    expect(trackTiming(starts[0], 'frame_timing')).toMatchObject({ presented_frames: 8 })
    expect(f.logs).toContainEqual(expect.stringMatching(/^avatar_readback backend=track_processor\b/))
    expect(f.logs).toContainEqual(expect.stringMatching(/category=decode_invalid .*width=64 height=12 invalid_repetitions=1\b/))
    expect(f.createReadback).not.toHaveBeenCalled()
    expect(f.sampleFrame).not.toHaveBeenCalled()
    f.playback.stop()
    expectTrackCounters(f.logs.find(line => line.startsWith('avatar_observer phase=stopped ')), {
      sampled_frames: 4, valid_frames: 3, invalid_frames: 1, null_samples: 0, observation_failures: 0,
      total_presentations: 4, cpu_hits: 4, duplicate_presentations: 0, canvas_fallbacks: 0,
    })
  } finally {
    f.playback.stop()
    now.mockRestore()
  }
})

test('track processor delivers a hit with null monotonic timings when performance.now is absent', () => {
  const descriptor = Object.getOwnPropertyDescriptor(performance, 'now')
  Object.defineProperty(performance, 'now', { configurable: true, value: undefined })
  try {
    const f = trackFixture()
    const hit = trackHit('A0')
    hit.sample = { ...hit.sample, copyStartMs: null, copyEndMs: null, predecodeStartMs: null, predecodeEndMs: null }
    f.source.consumeForFrame.mockReturnValueOnce(hit)
    f.emit(1)
    f.playback.stop()
    expect(f.onTurnObserved.mock.calls).toEqual([['A0']])
    const observed = f.logs.find(line => line.startsWith('avatar_turn_observed turn=A0 '))!
    expect(trackTiming(observed, 'observation_timing')).toEqual({
      callback_entry_ms: null, sampling_end_ms: null, decoding_end_ms: null,
      callback_to_sampling_ms: null, sampling_to_decoding_ms: null, callback_to_decoding_ms: null,
    })
    expect(trackTiming(observed, 'readback_timing')).toMatchObject({
      backend: 'track_processor', sequence: 1, generation: 1,
      copy_start_ms: null, copy_end_ms: null, predecode_start_ms: null, predecode_end_ms: null,
      delivery_ms: null, predecode_to_callback_ms: null, callback_to_delivery_ms: null,
    })
    expect(trackTiming(observed, 'frame_timing')).toMatchObject({ callback_now_ms: 95, presented_frames: 1 })
  } finally {
    if (descriptor) Object.defineProperty(performance, 'now', descriptor)
    else Reflect.deleteProperty(performance, 'now')
  }
})

test.each(['onTurnObserved', 'onPlaybackEnded'] as const)('track processor fences old work after %s restarts playback', async listener => {
  const restart = jest.fn(() => { f.playback.stop(); f.playback.start() })
  const f = trackFixture({ [listener]: (id: string) => { if (id === 'A0') restart() } })
  f.source.consumeForFrame.mockReturnValueOnce(trackHit('A0'))
  f.emit(1)
  if (listener === 'onPlaybackEnded') {
    await Promise.resolve()
    expect(f.onTurnChanged).toHaveBeenCalledTimes(1)
    f.onTurnChanged.mockClear()
    f.source.consumeForFrame.mockReturnValueOnce(trackHit('B1'))
    f.emit(2)
    expect(f.onPlaybackEnded).toHaveBeenCalledWith('A0', 'stripe', 'B1')
  }
  expect(restart).toHaveBeenCalledTimes(1)
  await Promise.resolve()
  expect(f.onTurnObserved.mock.calls).toEqual([['A0']])
  expect(f.onTurnChanged).not.toHaveBeenCalled()

  f.source.consumeForFrame.mockClear().mockReturnValueOnce(trackHit('D3'))
  f.video.late(listener === 'onPlaybackEnded' ? 1 : 0, 95, { presentedFrames: 3, mediaTime: 0.100001 })
  expect(f.source.consumeForFrame).not.toHaveBeenCalled()
  f.emit(1)
  await Promise.resolve()
  expect(f.onTurnObserved.mock.calls).toEqual([['A0'], ['D3']])
  expect(f.onTurnChanged).toHaveBeenCalledTimes(1)
  expect(f.onTurnChanged.mock.calls[0][0]).toBe('D3')
  expect(f.source.setObserving.mock.calls).toEqual([[true], [false], [true]])
  expect(f.createReadback).not.toHaveBeenCalled()
  f.playback.stop()
})

test('track processor deduplicates before dispatch on hits, misses, and Canvas recovery', () => {
  const f = trackFixture()
  f.source.consumeForFrame.mockReturnValueOnce(trackHit('A0')).mockImplementationOnce(() => {
    f.source.stats.invalidTimestampMisses++
    return { kind: 'miss', reason: 'invalid_timestamp' }
  })
  f.emit(1)
  f.emit(1)
  f.emit(2)
  f.emit(2)
  expect(f.source.consumeForFrame).toHaveBeenCalledTimes(2)
  expect(f.sampleFrame).toHaveBeenCalledTimes(1)

  f.playback.rebindSource(undefined)
  f.sampleFrame.mockReturnValue(pixels('D3') as ImageData)
  f.emit(2)
  f.sampleFrame.mockReturnValue(pixels('E4') as ImageData)
  f.emit(2)
  expect(f.source.consumeForFrame).toHaveBeenCalledTimes(2)
  expect(f.sampleFrame).toHaveBeenCalledTimes(2)
  expect(f.onTurnObserved.mock.calls).toEqual([['A0'], ['C2'], ['D3']])

  const turnStats = f.logs.filter(line => line.startsWith('avatar_readback_stats '))
  expect(turnStats).toHaveLength(3)
  expectTrackCounters(turnStats[2], { total_presentations: 3, cpu_hits: 1, duplicate_presentations: 2, canvas_fallbacks: 2 })
  f.playback.stop()
  expectTrackCounters(f.logs.find(line => line.startsWith('avatar_observer phase=stopped ')), {
    total_presentations: 3, cpu_hits: 1, duplicate_presentations: 3, canvas_fallbacks: 2,
    invalid_ts_misses: 1,
  })
})

test('track processor uses current Canvas pixels synchronously for a single miss in frame order', () => {
  const f = trackFixture()
  f.source.consumeForFrame.mockReturnValueOnce(trackHit('A0'))
    .mockReturnValueOnce({ kind: 'miss', reason: 'not_found' }).mockReturnValueOnce(trackHit('C2'))
  f.sampleFrame.mockReturnValue(pixels('B1') as ImageData)
  f.emit(1)
  f.emit(2)
  expect(f.sampleFrame).toHaveBeenCalledTimes(1)
  expect(f.onTurnObserved.mock.calls).toEqual([['A0'], ['B1']])
  f.sampleFrame.mockReturnValue(pixels('D3') as ImageData)
  f.emit(3)
  expect(f.onTurnObserved.mock.calls).toEqual([['A0'], ['B1'], ['C2']])
  expect(f.onPlaybackEnded.mock.calls).toEqual([['A0', 'stripe', 'B1'], ['B1', 'stripe', 'C2']])
  expect(f.sampleFrame).toHaveBeenCalledTimes(1)
  const observed = f.logs.find(line => line.startsWith('avatar_turn_observed turn=B1 '))
  expect(observed).toEqual(expect.stringContaining(' observation_timing='))
  expect(observed).not.toContain(' readback_timing=')
  f.playback.stop()
})

test.each(['track processor', 'Canvas recovery'])('foreign video skips lookup, sampling, and accounting during %s', backend => {
  const f = trackFixture()
  if (backend === 'Canvas recovery') f.playback.rebindSource(undefined)
  f.ownsVideo.mockReturnValue(false)
  f.emit(1)
  expect(f.ownsVideo).toHaveBeenCalled()
  expect(f.source.consumeForFrame).not.toHaveBeenCalled()
  expect(f.sampleFrame).not.toHaveBeenCalled()
  expect(f.onTurnObserved).not.toHaveBeenCalled()
  f.playback.stop()
  expectTrackCounters(f.logs.find(line => line.startsWith('avatar_observer phase=stopped ')), {
    total_presentations: 0, cpu_hits: 0, duplicate_presentations: 0, canvas_fallbacks: 0,
  })
})

test('video reset fences an already queued callback and admits a repeated frame counter on the new attachment', async () => {
  const f = trackFixture()
  f.source.consumeForFrame.mockReturnValueOnce(trackHit('A0'))
  f.emit(1)
  f.source.resetPresentationTracking.mockClear()
  f.playback.notifyVideoReset()
  expect(f.source.resetPresentationTracking).toHaveBeenCalledTimes(1)
  await Promise.resolve()
  expect(f.onTurnChanged).not.toHaveBeenCalled()

  f.source.consumeForFrame.mockClear().mockReturnValueOnce(trackHit('B1'))
  f.video.late(1, 96, { presentedFrames: 2, mediaTime: 0.140002 })
  expect(f.source.consumeForFrame).not.toHaveBeenCalled()
  expect(f.sampleFrame).not.toHaveBeenCalled()
  expect(f.onTurnObserved.mock.calls).toEqual([['A0']])
  f.emit(1)
  expect(f.onTurnObserved.mock.calls).toEqual([['A0'], ['B1']])
  expect(f.onPlaybackEnded).toHaveBeenCalledWith('A0', 'stripe', 'B1')
  await Promise.resolve()
  expect(f.onTurnChanged).toHaveBeenCalledTimes(1)
  expect(f.onTurnChanged.mock.calls[0][0]).toBe('B1')
  f.playback.stop()
})

test('rebind to Canvas fences the old callback and preserves the current turn and retired turns', async () => {
  const f = trackFixture()
  f.source.consumeForFrame.mockReturnValueOnce(trackHit('A0')).mockReturnValueOnce(trackHit('B1'))
  f.emit(1)
  f.emit(2)
  await Promise.resolve()
  expect(f.onPlaybackEnded.mock.calls).toEqual([['A0', 'stripe', 'B1']])
  f.onTurnChanged.mockClear()
  f.source.setObserving.mockClear()
  f.playback.rebindSource(undefined)
  expect(f.source.setObserving.mock.calls).toEqual([[false]])
  expect(f.logs).toContainEqual(expect.stringMatching(/^avatar_readback backend=canvas2d\b/))
  f.video.late(2, 95, { presentedFrames: 3, mediaTime: 0.180003 })
  expect(f.sampleFrame).not.toHaveBeenCalled()

  f.sampleFrame.mockReturnValue(pixels('A0') as ImageData)
  f.emit(3)
  expect(f.onTurnObserved.mock.calls).toEqual([['A0'], ['B1']])
  f.sampleFrame.mockReturnValue(pixels('B1') as ImageData)
  f.emit(4)
  await Promise.resolve()
  expect(f.onTurnChanged).not.toHaveBeenCalled()
  expect(f.logs.filter(line => line.startsWith('avatar_response_started turn=B1 '))).toHaveLength(1)
  f.sampleFrame.mockReturnValue(pixels('C2') as ImageData)
  f.emit(5)
  expect(f.onTurnObserved.mock.calls).toEqual([['A0'], ['B1'], ['B1'], ['C2']])
  expect(f.onPlaybackEnded.mock.calls).toEqual([['A0', 'stripe', 'B1'], ['B1', 'stripe', 'C2']])
  expect(f.source.consumeForFrame).toHaveBeenCalledTimes(2)
  expect(f.createReadback).not.toHaveBeenCalled()
  f.playback.stop()
})

test('Canvas sampler skips frames shorter than the stripe and samples once the full stripe fits', () => {
  const image = pixels('A0') as ImageData
  const context = { drawImage: jest.fn(), getImageData: jest.fn(() => image) }
  const createElement = jest.fn(() => ({ getContext: () => context }))
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement } })
  try {
    const dimensions = { videoWidth: 64, videoHeight: 11 }
    const sample = createAvatarFrameSampler(dimensions as HTMLVideoElement)
    expect(sample()).toBeNull()
    expect(context.drawImage).not.toHaveBeenCalled()
    expect(context.getImageData).not.toHaveBeenCalled()
    dimensions.videoHeight = 12
    expect(sample()).toBe(image)
    expect(context.getImageData).toHaveBeenCalledWith(0, 0, 64, 12)
    dimensions.videoHeight = 11
    expect(sample()).toBeNull()
    expect(context.drawImage).toHaveBeenCalledTimes(1)
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'document', descriptor)
    else Reflect.deleteProperty(globalThis, 'document')
  }
})
