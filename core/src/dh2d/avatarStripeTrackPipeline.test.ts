import {
  createAvatarStripeTrackPipeline,
  extractStripeLumaFromPlanes,
  validateStripeVideoFrame,
  type AvatarTrackStripeSource,
} from './avatarStripeTrackPipeline'
import * as turnStripe from './turnStripe'

const { TURN_STRIPE_WIDTH, TURN_STRIPE_HEIGHT: height, TURN_STRIPE_THRESHOLD, stripeLumaFromImageData } = turnStripe
const idleHex = '020041306106'
const activeHex = '020141305636'
const idlePacket = { turnId: 'A0', rawAudioActive: false }
const activePacket = { turnId: 'A0', rawAudioActive: true }

function stripeRaster(hexes: string[], levels: [number, number, number]): Uint8Array {
  const width = hexes.length * TURN_STRIPE_WIDTH
  const raster = new Uint8Array(width * height)
  hexes.forEach((hex, repetition) => {
    for (let bit = 0; bit < 48; bit++) {
      const byte = Number.parseInt(hex.slice((bit >> 3) * 2, (bit >> 3) * 2 + 2), 16)
      const white = (byte >> (7 - bit % 8)) & 1
      const level = white ? levels[2] : levels[bit % 2]
      const x = repetition * TURN_STRIPE_WIDTH + (bit % 16) * 4
      const y = Math.floor(bit / 16) * 4
      for (let row = y; row < y + 4; row++) {
        raster.fill(level, row * width + x, row * width + x + 4)
      }
    }
  })
  return raster
}

const standardRgb = { primaries: 'bt709', transfer: 'iec61966-2-1', matrix: 'rgb', fullRange: true } as const
const formats = ['I420', 'NV12', 'I420A', 'RGBA', 'BGRA', 'RGBX', 'BGRX'] as const
const yuvFormats = ['I420', 'I420A', 'NV12'] as const
const rgbFormats = ['RGBA', 'BGRA', 'RGBX', 'BGRX'] as const
const width = TURN_STRIPE_WIDTH
const visibleRect = { x: 4, y: 6, width, height: 16 }
const geometry = { codedWidth: 80, codedHeight: 24, displayWidth: width, displayHeight: 16, visibleRect }

type GeometryInput = Parameters<typeof validateStripeVideoFrame>[0]

function frameGeometry(overrides: object = {}): GeometryInput {
  return { ...geometry, format: 'I420', colorSpace: {}, ...overrides } as GeometryInput
}

type Plane = { offset: number, stride: number }

function makePlanes(...sizes: [rows: number, rowBytes: number][]): { raw: Uint8Array, layout: Plane[] } {
  let length = 5
  const layout = sizes.map(([rows, rowBytes]) => {
    const plane = { offset: length, stride: rowBytes + 7 }
    length += rows * plane.stride + 3
    return plane
  })
  return { raw: new Uint8Array(length).fill(0xee), layout }
}

function packedStripe(format: typeof rgbFormats[number], luminance: Uint8Array, frameWidth: number) {
  const { raw, layout } = makePlanes([height, frameWidth * 4])
  const [{ offset, stride }] = layout
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < frameWidth; x++) {
      const level = luminance[y * frameWidth + x]
      const rgb = [level - 4, level, level + 4]
      if (format.startsWith('B')) rgb.reverse()
      const alpha = format.endsWith('A') ? 255 : 0
      raw.set([...rgb, alpha], offset + y * stride + x * 4)
    }
  }
  return { raw, layout }
}

type Chroma = readonly [u: number, v: number]

function yuvStripe(format: typeof yuvFormats[number], luminance: Uint8Array, frameWidth: number, chroma: (x: number, y: number) => Chroma) {
  const sizes: [number, number][] = [[height, frameWidth]]
  if (format === 'NV12') sizes.push([height / 2, frameWidth])
  else sizes.push([height / 2, frameWidth / 2], [height / 2, frameWidth / 2])
  if (format === 'I420A') sizes.push([height, frameWidth])
  const { raw, layout } = makePlanes(...sizes)
  const [yPlane, uvPlane, vPlane, alphaPlane] = layout
  for (let y = 0; y < height; y++) {
    raw.set(luminance.subarray(y * frameWidth, (y + 1) * frameWidth), yPlane.offset + y * yPlane.stride)
    if (alphaPlane) raw.fill(255, alphaPlane.offset + y * alphaPlane.stride, alphaPlane.offset + y * alphaPlane.stride + frameWidth)
  }
  for (let y = 0; y < height / 2; y++) {
    for (let x = 0; x < frameWidth / 2; x++) {
      const [u, v] = chroma(x, y)
      if (format === 'NV12') raw.set([u, v], uvPlane.offset + y * uvPlane.stride + x * 2)
      else {
        raw[uvPlane.offset + y * uvPlane.stride + x] = u
        raw[vPlane.offset + y * vPlane.stride + x] = v
      }
    }
  }
  return { raw, layout }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
  return { promise, resolve, reject }
}

class FakeTrack extends EventTarget {
  readyState = 'live'
  stop = jest.fn(() => { this.readyState = 'ended' })

  constructor(readonly kind: 'audio' | 'video') { super() }
}

class FakeStream {
  constructor(private readonly tracks: FakeTrack[]) {}

  getTracks() { return [...this.tracks] }
  getAudioTracks() { return this.tracks.filter(track => track.kind === 'audio') }
  getVideoTracks() { return this.tracks.filter(track => track.kind === 'video') }
}

class ForwardedFrame {
  close = jest.fn()

  constructor(readonly input: InputFrame, readonly timestamp: number | undefined, readonly mode: 'tagged' | 'clone') {}
}

class InputFrame {
  readonly format = 'RGBA'
  readonly colorSpace = standardRgb
  readonly codedWidth = geometry.codedWidth
  readonly codedHeight = geometry.codedHeight
  readonly displayWidth = geometry.displayWidth
  readonly displayHeight = geometry.displayHeight
  readonly visibleRect = geometry.visibleRect
  readonly stripe = packedStripe('RGBA', stripeRaster([activeHex], [127, 128, 129]), width)
  readonly allocationSize = jest.fn<number, [{ rect: DOMRectInit }]>(() => this.stripe.raw.length)
  readonly copyTo = jest.fn<Promise<Plane[]>, [Uint8Array, { rect: DOMRectInit }]>(async destination => {
    destination.set(this.stripe.raw)
    return this.stripe.layout
  })
  readonly close = jest.fn()
  readonly clone = jest.fn(() => new ForwardedFrame(this, this.timestamp, 'clone'))

  constructor(readonly timestamp: number | undefined) {}
}

type ReadResult = { value?: InputFrame, done: boolean }

const originalGlobals = new Map<string, PropertyDescriptor | undefined>()
let currentSource: AvatarTrackStripeSource | null = null

function installGlobal(name: string, value: unknown) {
  originalGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
}

afterEach(() => {
  currentSource?.dispose()
  currentSource = null
  for (const [name, descriptor] of originalGlobals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  }
  originalGlobals.clear()
  jest.restoreAllMocks()
})

function harness(options: { nonce?: number, endOnListenerAttach?: boolean } = {}) {
  jest.spyOn(Math, 'random').mockReturnValue(((options.nonce ?? 1) - 0.5) / 997)
  let readStarted = deferred<void>()
  let pendingRead: ReturnType<typeof deferred<ReadResult>> | undefined
  const reader = {
    read: jest.fn(() => {
      pendingRead = deferred<ReadResult>()
      readStarted.resolve()
      return pendingRead.promise
    }),
    cancel: jest.fn(async () => { pendingRead?.resolve({ done: true }) }),
    releaseLock: jest.fn(),
  }
  const writer = {
    write: jest.fn<Promise<void>, [ForwardedFrame]>(async () => undefined),
    abort: jest.fn<Promise<void>, [Error]>(async () => undefined),
    close: jest.fn(async () => undefined),
    releaseLock: jest.fn(),
  }
  const audio = new FakeTrack('audio')
  const tapped = new FakeTrack('video')
  const video = Object.assign(new FakeTrack('video'), { clone: jest.fn(() => tapped) })
  const generator = new FakeTrack('video')
  const rawStream = new FakeStream([video, audio])
  const onPipelineError = jest.fn<void, [string]>()
  const processorInput = jest.fn()
  const generatorKind = jest.fn()
  const constructFrame = jest.fn()
  const addEventListener = video.addEventListener.bind(video)
  const addEndedListener = jest.spyOn(video, 'addEventListener').mockImplementation((type, listener, listenerOptions) => {
    addEventListener(type, listener, listenerOptions)
    if (type === 'ended' && options.endOnListenerAttach) video.readyState = 'ended'
  })
  const removeEndedListener = jest.spyOn(video, 'removeEventListener')

  installGlobal('MediaStream', FakeStream)
  installGlobal('MediaStreamTrackProcessor', class {
    readonly readable = { getReader: () => reader }
    constructor({ track }: { track: FakeTrack }) { processorInput(track) }
  })
  installGlobal('MediaStreamTrackGenerator', class {
    constructor({ kind }: { kind: string }) {
      generatorKind(kind)
      return Object.assign(generator, { writable: { getWriter: () => writer } })
    }
  })
  installGlobal('VideoFrame', class extends ForwardedFrame {
    constructor(input: InputFrame, { timestamp }: { timestamp: number }) {
      constructFrame(input, timestamp)
      super(input, timestamp, 'tagged')
    }
  })

  function create() {
    currentSource = createAvatarStripeTrackPipeline({ rawStream: rawStream as unknown as MediaStream, onPipelineError })
    return currentSource
  }

  function start(observing = true) {
    const source = create()
    if (!source) throw new Error('Expected a track stripe source')
    if (observing) source.setObserving(true)
    return source
  }

  async function deliver(value?: InputFrame) {
    await readStarted.promise
    const read = pendingRead
    if (!read) throw new Error('Expected a pending processor read')
    pendingRead = undefined
    readStarted = deferred<void>()
    read.resolve({ value, done: !value })
  }

  async function forward(input: InputFrame): Promise<ForwardedFrame> {
    const index = writer.write.mock.calls.length
    await deliver(input)
    // The next read starts after the preceding iteration releases both frames.
    await readStarted.promise
    expect(writer.write.mock.calls).toHaveLength(index + 1)
    const [output] = writer.write.mock.calls[index]
    expect(output.input).toBe(input)
    expect(input.close).toHaveBeenCalledTimes(1)
    expect(output.close).toHaveBeenCalledTimes(1)
    const writeOrder = writer.write.mock.invocationCallOrder[index]
    expect(output.close.mock.invocationCallOrder[0]).toBeGreaterThan(writeOrder)
    expect(input.close.mock.invocationCallOrder[0]).toBeGreaterThan(writeOrder)
    return output
  }

  function backpressure() {
    const writeStarted = deferred<ForwardedFrame>()
    const write = deferred<void>()
    const nativeWriter = new WritableStream<ForwardedFrame>({
      write(frame) {
        writeStarted.resolve(frame)
        return write.promise
      },
    }).getWriter()
    writer.write.mockImplementationOnce(frame => nativeWriter.write(frame))
    writer.abort.mockImplementationOnce(error => nativeWriter.abort(error))
    writer.releaseLock.mockImplementationOnce(() => nativeWriter.releaseLock())
    // Model the generator settling its sink write on stop. WritableStream's
    // abort alone waits for an already-running sink write to settle.
    generator.stop.mockImplementationOnce(() => {
      generator.readyState = 'ended'
      write.reject(new Error('generator stopped'))
    })
    return writeStarted.promise
  }

  function expectOriginalTracksPreserved() {
    expect(audio.stop).not.toHaveBeenCalled()
    expect(video.stop).not.toHaveBeenCalled()
    expect(audio.readyState).toBe('live')
    expect(rawStream.getTracks()).toEqual([video, audio])
  }

  return {
    create, start, deliver, forward, backpressure, waitForRead: () => readStarted.promise,
    reader, writer, audio, video, tapped, generator, onPipelineError,
    constructFrame, processorInput, generatorKind, addEndedListener, removeEndedListener, expectOriginalTracksPreserved,
  }
}

function consume(source: AvatarTrackStripeSource, tagUs: number, presentedFrames?: number, rtpTimestamp?: number) {
  return source.consumeForFrame(tagUs / 1_000_000, { presentedFrames, rtpTimestamp })
}

function timestampOf(frame: ForwardedFrame): number {
  if (frame.timestamp === undefined) throw new Error('Expected a forwarded timestamp')
  return frame.timestamp
}

describe('avatar stripe track frame identity', () => {
  test('publishes a decoded sample before write and preserves the long-running timeline within 1 ms', async () => {
    const h = harness()
    const source = h.start()
    const input = new InputFrame(517512544872)
    const atWrite = jest.fn((frame: ForwardedFrame) => consume(source, timestampOf(frame), 1))
    h.writer.write.mockImplementationOnce(async frame => { atWrite(frame) })
    const output = await h.forward(input)

    expect(output.mode).toBe('tagged')
    expect(output.timestamp).toBe(517512544001)
    expect(Math.abs(timestampOf(output) - input.timestamp!)).toBeLessThan(1000)
    expect(atWrite).toHaveReturnedWith({
      kind: 'hit',
      sample: expect.objectContaining({ tagUs: output.timestamp, width, height, packet: activePacket, tokens: ['A0'], failures: 0 }),
    })
    expect(h.processorInput).toHaveBeenCalledWith(h.tapped)
    expect(h.generatorKind).toHaveBeenCalledWith('video')
    expect(source.stream.getVideoTracks()).toEqual([h.generator])
    expect(source.stream.getAudioTracks()).toEqual([h.audio])
    const rect = { x: 4, y: 6, width, height }
    expect(input.allocationSize).toHaveBeenCalledWith({ rect })
    expect(input.copyTo).toHaveBeenCalledWith(expect.any(Uint8Array), { rect })
    expect(input.clone).not.toHaveBeenCalled()
  })

  test('taps the selected video and forwards only the selected audio from a multi-track stream', async () => {
    const h = harness()
    const extraVideo = Object.assign(new FakeTrack('video'), { clone: jest.fn() })
    const extraAudio = new FakeTrack('audio')
    const rawStream = new FakeStream([extraVideo, extraAudio, h.video, h.audio]) as unknown as MediaStream
    currentSource = createAvatarStripeTrackPipeline({
      rawStream, videoTrack: rawStream.getVideoTracks()[1], audioTrack: rawStream.getAudioTracks()[1],
      onPipelineError: h.onPipelineError,
    })

    expect(extraVideo.clone).not.toHaveBeenCalled()
    expect(h.processorInput).toHaveBeenCalledWith(h.tapped)
    const outputAudio = currentSource?.stream.getAudioTracks()
    expect(outputAudio).toHaveLength(1)
    expect(outputAudio?.[0]).toBe(h.audio)
    currentSource?.dispose()
    await currentSource?.retired
  })

  test('defaults to the first video and all audio tracks from a multi-track stream', async () => {
    const h = harness()
    const extraVideo = Object.assign(new FakeTrack('video'), { clone: jest.fn() })
    const extraAudio = new FakeTrack('audio')
    const rawStream = new FakeStream([h.video, h.audio, extraVideo, extraAudio]) as unknown as MediaStream
    currentSource = createAvatarStripeTrackPipeline({ rawStream, onPipelineError: h.onPipelineError })

    expect(extraVideo.clone).not.toHaveBeenCalled()
    expect(h.processorInput).toHaveBeenCalledWith(h.tapped)
    const outputAudio = currentSource?.stream.getAudioTracks()
    expect(outputAudio).toHaveLength(2)
    expect(outputAudio?.[0]).toBe(h.audio)
    expect(outputAudio?.[1]).toBe(extraAudio)
    currentSource?.dispose()
    await currentSource?.retired
  })

  test('rejects a -40 ms timeline shift into another pending frame millisecond', async () => {
    const h = harness()
    const source = h.start()
    const first = await h.forward(new InputFrame(517512544000))
    const second = await h.forward(new InputFrame(517512584000))
    expect(first.timestamp).toBe(517512544001)
    expect(second.timestamp).toBe(517512584002)
    expect(source.consumeForFrame(timestampOf(second) / 1_000_000 - 0.040)).toEqual({ kind: 'miss', reason: 'startup' })
    expect(consume(source, timestampOf(first)).kind).toBe('hit')
    expect(consume(source, timestampOf(second)).kind).toBe('hit')
  })

  test('invalidates a pending tag before writing an untouched frame that aliases it after a -40 ms shift', async () => {
    const h = harness()
    const source = h.start()
    const first = await h.forward(new InputFrame(100000))
    const second = await h.forward(new InputFrame(140000))
    expect(first.timestamp).toBe(100001)
    expect(second.timestamp).toBe(140002)

    const shiftedLookup = jest.fn(source.consumeForFrame)
    h.writer.write.mockImplementationOnce(async frame => { shiftedLookup((timestampOf(frame) - 40_000) / 1_000_000) })
    const untouched = await h.forward(new InputFrame(140001))
    expect(untouched.mode).toBe('clone')
    expect(untouched.timestamp).toBe(140001)
    expect(shiftedLookup).toHaveBeenCalledWith(0.100001)
    expect(shiftedLookup).toHaveReturnedWith({ kind: 'miss', reason: 'startup' })
    expect(source.stats).toMatchObject({ untaggedFrames: 1, startupMisses: 1, hits: 0 })
  })

  test.each([100001, 100002, 100003])('invalidates pending skipped tag %i before writing untouched 100002', async skippedTag => {
    const skippedNonce = skippedTag % 1000
    const h = harness({ nonce: skippedNonce === 1 ? 997 : skippedNonce - 1 })
    const source = h.start()
    const previous = await h.forward(new InputFrame(60000))
    expect(consume(source, timestampOf(previous)).kind).toBe('hit')
    const decode = jest.spyOn(turnStripe, 'decodeTurnStripe')
    const skipped = await h.forward(new InputFrame(100000))
    expect(skipped.timestamp).toBe(skippedTag)
    expect(decode).toHaveReturnedWith({ packet: activePacket, tokens: ['A0'], failures: 0 })
    const atWrite = jest.fn(() => [100001, 100002, 100003].map(tag => consume(source, tag)))
    h.writer.write.mockImplementationOnce(async () => { atWrite() })
    const untouched = await h.forward(new InputFrame(100002))
    expect(untouched.mode).toBe('clone')
    expect(untouched.timestamp).toBe(100002)
    expect(atWrite).toHaveReturnedWith(Array.from({ length: 3 }, () => ({ kind: 'miss', reason: 'not_found' })))
    expect(source.stats).toMatchObject({ untaggedFrames: 1, hits: 1, misses: 3, prunedSkipped: 0, evictions: 0 })
  })

  test('rejects fractional microseconds and coarse milliseconds without consuming a pending sample', async () => {
    const h = harness({ nonce: 997 })
    const source = h.start()
    const first = await h.forward(new InputFrame(60000))
    expect(consume(source, timestampOf(first)).kind).toBe('hit')
    const pending = await h.forward(new InputFrame(100000))
    expect(pending.timestamp).toBe(100001)
    expect(source.consumeForFrame(0.1000014)).toEqual({ kind: 'miss', reason: 'invalid_timestamp' })
    expect(source.consumeForFrame(0.100)).toEqual({ kind: 'miss', reason: 'invalid_timestamp' })
    expect(source.stats).toMatchObject({ invalidTimestampMisses: 2, startupMisses: 0, misses: 0 })
    expect(consume(source, 100001).kind).toBe('hit')
  })

  test('clones duplicate, backward, and unusable input timestamps without decoding or retiming them', async () => {
    const h = harness()
    const source = h.start()
    expect(source.consumeForFrame(null)).toEqual({ kind: 'miss', reason: 'startup' })
    const first = await h.forward(new InputFrame(100123))
    expect(consume(source, timestampOf(first)).kind).toBe('hit')
    for (const timestamp of [100123, 100872, 60111, undefined, -1, NaN, Infinity]) {
      const input = new InputFrame(timestamp)
      const output = await h.forward(input)
      expect(output.mode).toBe('clone')
      expect(output.timestamp).toBe(timestamp)
      expect(input.clone).toHaveBeenCalledTimes(1)
      expect(input.copyTo).not.toHaveBeenCalled()
    }
    expect(consume(source, 60111)).toEqual({ kind: 'miss', reason: 'not_found' })
    expect(consume(source, 100872)).toEqual({ kind: 'miss', reason: 'not_found' })
    expect(source.stats).toMatchObject({ untaggedFrames: 7, hits: 1, misses: 2, startupMisses: 1, invalidTimestampMisses: 0 })
    expect(h.constructFrame).toHaveBeenCalledTimes(1)
  })

  test('deduplicates an exact presentation and rejects ambiguous counters or conflicting RTP', async () => {
    const h = harness()
    const source = h.start()
    const [first, second] = [await h.forward(new InputFrame(100000)), await h.forward(new InputFrame(140000))]
    const firstTag = timestampOf(first)
    const secondTag = timestampOf(second)
    expect(consume(source, firstTag, 1, 90)).toMatchObject({ kind: 'hit', sample: { packet: activePacket } })
    expect(consume(source, firstTag, 1, 90)).toEqual({ kind: 'duplicate', tagUs: firstTag })
    expect(source.stats).toMatchObject({ hits: 1, duplicateHits: 1, misses: 0, startupMisses: 0 })
    expect(consume(source, firstTag, 2, 90)).toEqual({ kind: 'miss', reason: 'ambiguous' })
    expect(consume(source, firstTag)).toEqual({ kind: 'miss', reason: 'ambiguous' })
    expect(consume(source, secondTag, 2, 90)).toEqual({ kind: 'miss', reason: 'ambiguous' })
    expect(consume(source, secondTag, 2, 180)).toMatchObject({ kind: 'hit', sample: { packet: activePacket } })
    expect(source.stats).toMatchObject({ hits: 2, duplicateHits: 1, misses: 3, prunedSkipped: 0 })
  })

  test('evicts beyond 32 pending samples and prunes older skipped frames only on a hit', async () => {
    const h = harness()
    const source = h.start()
    const tags: number[] = []
    for (let i = 0; i < 33; i++) tags.push(timestampOf(await h.forward(new InputFrame(100000 + i * 40000))))
    expect(source.stats).toMatchObject({ evictions: 1, prunedSkipped: 0 })
    expect(consume(source, tags[0])).toEqual({ kind: 'miss', reason: 'startup' })
    expect(consume(source, tags[1]).kind).toBe('hit')
    expect(consume(source, tags[3]).kind).toBe('hit')
    expect(source.stats).toMatchObject({ evictions: 1, prunedSkipped: 1 })
    expect(consume(source, tags[2])).toEqual({ kind: 'miss', reason: 'not_found' })
    expect(consume(source, tags[4]).kind).toBe('hit')
  })

  test('starts each observation window on its first verified hit and skips copy while unobserved', async () => {
    const h = harness()
    const source = h.start(false)
    const unobserved = new InputFrame(100000)
    const oldTag = timestampOf(await h.forward(unobserved))
    expect(unobserved.copyTo).not.toHaveBeenCalled()
    source.setObserving(true)
    expect(consume(source, oldTag)).toEqual({ kind: 'miss', reason: 'startup' })
    const firstHit = timestampOf(await h.forward(new InputFrame(140000)))
    expect(consume(source, firstHit, 1).kind).toBe('hit')
    source.resetPresentationTracking()
    expect(consume(source, firstHit, 1)).toEqual({ kind: 'miss', reason: 'startup' })
    expect(source.stats).toMatchObject({ startupMisses: 2, hits: 1, duplicateHits: 0, misses: 0 })
  })
})

describe('avatar stripe geometry and plane validation', () => {
  test.each(formats)('accepts %s with an aligned visible offset and padding on both coded axes', format => {
    const colorSpace = format.startsWith('I') || format === 'NV12' ? {} : standardRgb
    expect(validateStripeVideoFrame(frameGeometry({ format, colorSpace }))).toEqual({ x: 4, y: 6, width, height })
  })

  const invalidGeometry: [string, object][] = [
    ['visible height outside coded bounds', { visibleRect: { ...visibleRect, y: 10 } }],
    ['visible width outside coded bounds', { visibleRect: { ...visibleRect, x: 18 } }],
    ['horizontal scaling', { displayWidth: width + 2 }],
    ['vertical scaling', { displayHeight: 18 }],
    ['odd 4:2:0 visible x', { visibleRect: { ...visibleRect, x: 3 } }],
    ['odd 4:2:0 visible y', { visibleRect: { ...visibleRect, y: 5 }, format: 'NV12' }],
    ['odd 4:2:0 visible width', { visibleRect: { ...visibleRect, width: width + 1 }, displayWidth: width + 1, format: 'I420A' }],
    ['rotation', { rotation: 90 }],
    ['flip', { flip: true }],
    ['stripe shorter than 12 rows', { visibleRect: { ...visibleRect, height: 11 }, displayHeight: 11 }],
    ['non-finite coded size', { codedWidth: Infinity }],
    ['fractional coded size', { codedHeight: 24.5 }],
    ['absent visible rectangle', { visibleRect: null }],
    ['unsupported pixel format', { format: 'I422' }],
  ]
  test.each(invalidGeometry)('rejects %s', (_label, overrides) => {
    expect(validateStripeVideoFrame(frameGeometry(overrides))).toBeNull()
  })

  test.each([
    { transfer: 'pq' }, { transfer: 'hlg' }, { transfer: 'linear' },
    { matrix: 'bt2020-ncl' }, { matrix: 'smpte240m' }, { matrix: 'fcc' },
    { primaries: 'bt2020' }, { primaries: 'smpte432' }, { primaries: 'bt470bg' }, { primaries: 'smpte170m' },
  ])('rejects unsupported YUV color space %j', colorSpace => {
    for (const format of yuvFormats) expect(validateStripeVideoFrame(frameGeometry({ format, colorSpace }))).toBeNull()
  })

  test.each([
    { primaries: 'smpte432' }, { primaries: 'bt2020' }, { primaries: 'bt470bg' }, { primaries: 'smpte170m' },
    { transfer: 'pq' }, { transfer: 'linear' }, { transfer: 'bt709' }, { transfer: 'smpte170m' },
    { matrix: 'bt709' }, { fullRange: false },
  ])('rejects unsupported packed RGB color space %j', overrides => {
    for (const format of rgbFormats) {
      const colorSpace = { ...standardRgb, ...overrides }
      expect(validateStripeVideoFrame(frameGeometry({ format, colorSpace }))).toBeNull()
    }
  })

  test.each(rgbFormats)('uses padded %s rows and decodes opaque packed RGB at the threshold', format => {
    const raster = stripeRaster([activeHex], [127, 128, 129])
    const { raw, layout } = packedStripe(format, raster, width)
    const luma = new Float32Array(raster.length)
    expect(extractStripeLumaFromPlanes(format, raw, layout, width, height, standardRgb, luma)).toBe(true)
    expect(luma).toEqual(Float32Array.from(raster))
    expect(turnStripe.decodeTurnStripe(luma, width)).toEqual({ packet: activePacket, tokens: ['A0'], failures: 0 })
  })

  const invalidPlane: [string, Partial<Plane>][] = [
    ['negative offset', { offset: -1 }],
    ['fractional offset', { offset: 0.5 }],
    ['offset beyond the copied bytes', { offset: 10000 }],
    ['short stride', { stride: width * 4 - 1 }],
    ['fractional stride', { stride: width * 4 + 0.5 }],
    ['non-finite stride', { stride: Infinity }],
  ]
  test.each(invalidPlane)('rejects packed storage with %s', (_label, overrides) => {
    const { raw, layout } = packedStripe('RGBA', stripeRaster([idleHex], [127, 128, 129]), width)
    const luma = new Float32Array(width * height)
    expect(extractStripeLumaFromPlanes('RGBA', raw, [{ ...layout[0], ...overrides }], width, height, standardRgb, luma)).toBe(false)
  })

  test.each(yuvFormats)('rejects missing, undersized, or truncated %s planes', format => {
    const raster = stripeRaster([idleHex], [125, 126, 127])
    const { raw, layout } = yuvStripe(format, raster, width, () => [128, 128])
    const colorSpace = { matrix: 'smpte170m', fullRange: false } as const
    const luma = new Float32Array(raster.length)
    expect(extractStripeLumaFromPlanes(format, raw, layout.slice(0, -1), width, height, colorSpace, luma)).toBe(false)
    layout.forEach((plane, index) => {
      const fullResolution = index === 0 || index === 3
      const rowBytes = fullResolution || format === 'NV12' ? width : width / 2
      const rows = fullResolution ? height : height / 2
      const shortStride = layout.map((entry, i) => i === index ? { ...entry, stride: rowBytes - 1 } : entry)
      expect(extractStripeLumaFromPlanes(format, raw, shortStride, width, height, colorSpace, luma)).toBe(false)
      const outOfBounds = layout.map((entry, i) => i === index ? { ...entry, offset: raw.length - (rows - 1) * plane.stride - rowBytes + 1 } : entry)
      expect(extractStripeLumaFromPlanes(format, raw, outOfBounds, width, height, colorSpace, luma)).toBe(false)
    })
  })

  test.each(['RGBA', 'BGRA', 'I420A'] as const)('rejects %s with a non-opaque last stripe pixel', format => {
    const raster = stripeRaster([activeHex], [127, 128, 129])
    const { raw, layout } = format === 'I420A'
      ? yuvStripe(format, raster, width, () => [128, 128])
      : packedStripe(format, raster, width)
    const { offset, stride } = layout[layout.length - 1]
    raw[offset + (height - 1) * stride + (format === 'I420A' ? width : width * 4) - 1] = 254
    const colorSpace = format === 'I420A' ? {} : standardRgb
    expect(extractStripeLumaFromPlanes(format, raw, layout, width, height, colorSpace, new Float32Array(raster.length))).toBe(false)
  })

  test('skips the decoder when malformed planes follow a valid stripe', async () => {
    const decode = jest.spyOn(turnStripe, 'decodeTurnStripe')
    const h = harness()
    const source = h.start()
    const good = new InputFrame(100000)
    const previous = await h.forward(good)
    expect(consume(source, timestampOf(previous))).toMatchObject({ kind: 'hit', sample: { packet: activePacket } })
    expect(decode).toHaveBeenCalledTimes(1)
    const malformed = new InputFrame(140000)
    malformed.copyTo.mockResolvedValueOnce([{ offset: 0, stride: width * 4 - 1 }])
    const next = await h.forward(malformed)
    expect(decode).toHaveBeenCalledTimes(1)
    expect(consume(source, timestampOf(next))).toEqual({ kind: 'miss', reason: 'not_found' })
    expect(source.stats).toMatchObject({ hits: 1, unsupportedFrames: 1, extractionFailures: 0, misses: 1 })
  })
})

type Matrix = 'bt470bg' | 'smpte170m' | 'bt709'

// Reference conversion derives RGB from normalized component ranges and the
// matrix's red/green/blue weights. It does not read the plane layout.
function referenceRgb(y: number, [u, v]: Chroma, matrix: Matrix, fullRange: boolean): number[] {
  const [kr, kb] = matrix === 'bt709' ? [0.2126, 0.0722] : [0.299, 0.114]
  const luma = (y - (fullRange ? 0 : 16)) / (fullRange ? 255 : 219)
  const cb = (u - 128) / (fullRange ? 255 : 224)
  const cr = (v - 128) / (fullRange ? 255 : 224)
  const red = luma + 2 * (1 - kr) * cr
  const blue = luma + 2 * (1 - kb) * cb
  const green = (luma - kr * red - kb * blue) / (1 - kr - kb)
  return [red, green, blue].map(channel => Math.max(0, Math.min(255, Math.round(channel * 255))))
}

function referenceImage(luminance: Uint8Array, frameWidth: number, chroma: (x: number, y: number) => Chroma, matrix: Matrix, fullRange: boolean) {
  const data = new Uint8ClampedArray(luminance.length * 4)
  luminance.forEach((y, index) => {
    const xChroma = (index % frameWidth) >> 1
    const yChroma = Math.floor(index / frameWidth) >> 1
    data.set([...referenceRgb(y, chroma(xChroma, yChroma), matrix, fullRange), 255], index * 4)
  })
  return { data, width: frameWidth, height }
}

const colorCases = yuvFormats.flatMap(format =>
  (['bt470bg', 'smpte170m', 'bt709'] as const).flatMap(matrix =>
    [false, true].map(fullRange => ({ format, matrix, fullRange })),
  ),
)

describe('avatar stripe color and Canvas decoder parity', () => {
  test.each(colorCases)('$format $matrix fullRange=$fullRange matches reference pixels and V2 decoding', ({ format, matrix, fullRange }) => {
    const levels: [number, number, number] = fullRange ? [127, 128, 129] : [125, 126, 127]
    const cases = [
      { hexes: [idleHex, idleHex], packet: idlePacket, tokens: ['A0', 'A0'], failures: 0 },
      { hexes: [activeHex, activeHex], packet: activePacket, tokens: ['A0', 'A0'], failures: 0 },
      { hexes: ['820141305636', activeHex], packet: activePacket, tokens: ['A0'], failures: 1 },
      { hexes: [idleHex, activeHex], packet: null, tokens: [], failures: 0 },
    ]
    for (const { hexes, ...expected } of cases) {
      const frameWidth = hexes.length * width
      const raster = stripeRaster(hexes, levels)
      // Put clipped colors in two dark cells, leaving all three near-threshold levels elsewhere.
      const edges: Chroma[] = [[0, 255], [255, 0], [16, 240], [240, 16]]
      const chroma = (x: number, y: number): Chroma => y < 2 && x >= 2 && x < 4 ? edges[y * 2 + x - 2] : [128, 128]
      for (let row = 0; row < 4; row++) raster.fill(fullRange ? 5 : 20, row * frameWidth + 4, row * frameWidth + 8)
      const { raw, layout } = yuvStripe(format, raster, frameWidth, chroma)
      const out = new Float32Array(raster.length)
      const colorSpace = { matrix, fullRange, primaries: 'bt709', transfer: 'bt709' } as const
      expect(validateStripeVideoFrame(frameGeometry({ format, colorSpace }))).not.toBeNull()
      expect(extractStripeLumaFromPlanes(format, raw, layout, frameWidth, height, colorSpace, out)).toBe(true)
      const canvasLuma = stripeLumaFromImageData(referenceImage(raster, frameWidth, chroma, matrix, fullRange))
      expect(canvasLuma).toEqual(expect.arrayContaining([127, 128, 129]))
      expect(out).toEqual(Float32Array.from(canvasLuma))
      expect(turnStripe.decodeTurnStripe(canvasLuma, frameWidth)).toEqual(expected)
      expect(turnStripe.decodeTurnStripe(out, frameWidth)).toEqual(expected)
    }
  })

  // RGB values captured from Chromium 134 Canvas2D for limited-range BT.709 I420.
  test.each([
    { y: 16, u: 128, v: 128, luma: 0, bit: 0 },
    { y: 63, u: 128, v: 128, luma: 55, bit: 0 },
    { y: 125, u: 128, v: 128, luma: 127, bit: 0 },
    { y: 126, u: 128, v: 128, luma: 128, bit: 0 },
    { y: 127, u: 128, v: 128, luma: 129, bit: 1 },
    { y: 128, u: 128, v: 128, luma: 130, bit: 1 },
    { y: 235, u: 128, v: 128, luma: 255, bit: 1 },
    { y: 126, u: 100, v: 160, luma: (185 + 117 + 69) / 3, bit: 0 },
    { y: 63, u: 123, v: 125, luma: (49 + 57 + 44) / 3, bit: 0 },
  ])('matches Chromium 134 Canvas2D luma and bit for I420 ($y, $u, $v)', ({ y, u, v, luma, bit }) => {
    const raster = new Uint8Array(width * height).fill(y)
    const { raw, layout } = yuvStripe('I420', raster, width, () => [u, v])
    for (const transfer of ['bt709', 'smpte170m', 'iec61966-2-1', null, undefined]) {
      const out = new Float64Array(raster.length)
      const colorSpace = { primaries: 'bt709', transfer, matrix: 'bt709', fullRange: false } as const
      expect(validateStripeVideoFrame(frameGeometry({ colorSpace }))).not.toBeNull()
      expect(extractStripeLumaFromPlanes('I420', raw, layout, width, height, colorSpace, out)).toBe(true)
      expect(out).toEqual(new Float64Array(raster.length).fill(luma))
      expect(Number(out[0] > TURN_STRIPE_THRESHOLD)).toBe(bit)
    }
  })

  test('the limited BT.709 reference reproduces the captured RGB vector and V2 packet', () => {
    const raster = stripeRaster([activeHex], [125, 126, 127])
    const chroma = (x: number, y: number): Chroma => x < 2 && y < 2 ? [123, 125] : [128, 128]
    for (let y = 0; y < 4; y++) raster.fill(63, y * width, y * width + 4)
    const { raw, layout } = yuvStripe('I420', raster, width, chroma)
    const out = new Float64Array(raster.length)
    const canvas = referenceImage(raster, width, chroma, 'bt709', false)
    expect(Array.from(canvas.data.subarray(0, 4))).toEqual([49, 57, 44, 255])
    const canvasLuma = stripeLumaFromImageData(canvas)
    expect(extractStripeLumaFromPlanes('I420', raw, layout, width, height, { matrix: 'bt709', fullRange: false }, out)).toBe(true)
    expect(out).toEqual(Float64Array.from(canvasLuma))
    expect(turnStripe.decodeTurnStripe(out, width)).toEqual(turnStripe.decodeTurnStripe(canvasLuma, width))
    expect(turnStripe.decodeTurnStripe(out, width).packet).toEqual(activePacket)
  })

  test('matches Canvas when fractional RGB luma within a cell averages to exactly 128', async () => {
    const h = harness()
    const source = h.start()
    const input = new InputFrame(100000)
    const { raw, layout: [{ offset, stride }] } = input.stripe
    const rgba = new Uint8ClampedArray(width * height * 4)
    for (let row = 0; row < 4; row++) {
      // 127 1/3 and 128 2/3 round upward in Float32 and together cross the threshold.
      raw.set([127, 127, 128, 255, 128, 129, 129, 255, 128, 128, 128, 255, 128, 128, 128, 255], offset + row * stride)
    }
    for (let row = 0; row < height; row++) {
      const start = offset + row * stride
      rgba.set(raw.subarray(start, start + width * 4), row * width * 4)
    }
    const reference = turnStripe.decodeTurnStripe(stripeLumaFromImageData({ data: rgba, width, height }), width)
    expect(reference.packet).toEqual(activePacket)
    const output = await h.forward(input)
    expect(consume(source, timestampOf(output))).toMatchObject({ kind: 'hit', sample: reference })
  })
})

function holdCopy(input: InputFrame) {
  const copyStarted = deferred<void>()
  const copyFinished = deferred<Plane[]>()
  input.copyTo.mockImplementationOnce(destination => {
    destination.set(input.stripe.raw)
    copyStarted.resolve()
    return copyFinished.promise
  })
  return {
    started: copyStarted.promise,
    finish: () => copyFinished.resolve(input.stripe.layout),
  }
}

function expectRetiredResources(h: ReturnType<typeof harness>, mode: 'abort' | 'close') {
  expect(h.tapped.stop).toHaveBeenCalledTimes(1)
  expect(h.generator.stop).toHaveBeenCalledTimes(1)
  expect(h.reader.cancel).toHaveBeenCalledTimes(1)
  expect(h.writer[mode]).toHaveBeenCalledTimes(1)
  expect(h.writer[mode === 'abort' ? 'close' : 'abort']).not.toHaveBeenCalled()
  expect(h.reader.releaseLock).toHaveBeenCalledTimes(1)
  expect(h.writer.releaseLock).toHaveBeenCalledTimes(1)
  const releaseOrders = [h.reader.releaseLock, h.writer.releaseLock].map(release => release.mock.invocationCallOrder[0])
  for (const unblock of [h.tapped.stop, h.reader.cancel, h.writer[mode], h.generator.stop]) {
    expect(unblock.mock.invocationCallOrder[0]).toBeLessThan(Math.min(...releaseOrders))
  }
  expect(h.addEndedListener).toHaveBeenCalledTimes(1)
  expect(h.removeEndedListener).toHaveBeenCalledTimes(1)
  const [event, handler] = h.addEndedListener.mock.calls[0]
  expect(event).toBe('ended')
  expect(h.removeEndedListener.mock.calls[0].slice(0, 2)).toEqual([event, handler])
  h.expectOriginalTracksPreserved()
}

describe('avatar stripe pipeline resource ownership', () => {
  test('closes both frames and continues when copyTo rejects', async () => {
    const h = harness()
    const source = h.start()
    const input = new InputFrame(100000)
    input.copyTo.mockRejectedValueOnce(new Error('copy failed'))
    const output = await h.forward(input)
    expect(consume(source, timestampOf(output))).toEqual({ kind: 'miss', reason: 'startup' })
    expect(source.stats).toMatchObject({ extractionFailures: 1, hits: 0, unsupportedFrames: 0 })
    const next = await h.forward(new InputFrame(140000))
    expect(consume(source, timestampOf(next))).toMatchObject({ kind: 'hit', sample: { packet: activePacket } })
    expect(h.onPipelineError).not.toHaveBeenCalled()
  })

  test('disposes during copyTo and closes the input without creating an output', async () => {
    const h = harness()
    const source = h.start()
    const input = new InputFrame(100000)
    const copy = holdCopy(input)
    await h.deliver(input)
    await copy.started
    expect(input.close).not.toHaveBeenCalled()
    source.dispose()
    expect(h.reader.cancel).toHaveBeenCalledTimes(1)
    expect(h.writer.abort).toHaveBeenCalledTimes(1)
    expect(h.reader.releaseLock).not.toHaveBeenCalled()
    copy.finish()
    await source.retired
    expect(input.close).toHaveBeenCalledTimes(1)
    expect(h.constructFrame).not.toHaveBeenCalled()
    expect(h.writer.write).not.toHaveBeenCalled()
    expect(h.onPipelineError).not.toHaveBeenCalled()
    expectRetiredResources(h, 'abort')
  })

  test('fences a pending copy across stop and start while still closing both forwarded frames', async () => {
    const h = harness()
    const source = h.start()
    const decode = jest.spyOn(turnStripe, 'decodeTurnStripe')
    const oldInput = new InputFrame(100000)
    const copy = holdCopy(oldInput)
    const oldOutput = h.forward(oldInput)
    await copy.started
    source.setObserving(false)
    source.setObserving(true)
    copy.finish()
    const oldTag = timestampOf(await oldOutput)
    expect(decode).not.toHaveBeenCalled()
    expect(consume(source, oldTag)).toEqual({ kind: 'miss', reason: 'startup' })
    const newTag = timestampOf(await h.forward(new InputFrame(140000)))
    expect(decode).toHaveBeenCalledTimes(1)
    expect(consume(source, newTag)).toMatchObject({ kind: 'hit', sample: { packet: activePacket } })
    expect(consume(source, oldTag)).toEqual({ kind: 'miss', reason: 'not_found' })
  })

  test('closes the input and retires if the tagged VideoFrame constructor throws', async () => {
    const h = harness()
    const source = h.start()
    h.constructFrame.mockImplementationOnce(() => { throw new Error('retag failed') })
    const input = new InputFrame(100000)
    await h.deliver(input)
    await source.retired
    expect(h.constructFrame).toHaveBeenCalledWith(input, 100001)
    expect(input.close).toHaveBeenCalledTimes(1)
    expect(h.writer.write).not.toHaveBeenCalled()
    expect(h.onPipelineError.mock.calls).toEqual([['track_processor_stream_error']])
    expect(source.active).toBe(false)
    expectRetiredResources(h, 'abort')
  })

  test('closes both frames and removes the failed write tag before notifying recovery', async () => {
    const h = harness()
    const source = h.start()
    const previous = await h.forward(new InputFrame(100000))
    expect(consume(source, timestampOf(previous)).kind).toBe('hit')
    const input = new InputFrame(140000)
    const atClose = jest.fn(() => consume(source, 140002))
    const atError = jest.fn(() => consume(source, 140002))
    h.onPipelineError.mockImplementation(() => { atError() })
    h.writer.write.mockImplementationOnce(async frame => {
      frame.close.mockImplementation(() => { atClose() })
      throw new Error('generator write failed')
    })
    await h.deliver(input)
    await source.retired
    const [output] = h.writer.write.mock.calls[1]
    expect(output.input).toBe(input)
    expect(output.timestamp).toBe(140002)
    expect(input.close).toHaveBeenCalledTimes(1)
    expect(output.close).toHaveBeenCalledTimes(1)
    const errorOrder = h.onPipelineError.mock.invocationCallOrder[0]
    expect(input.close.mock.invocationCallOrder[0]).toBeLessThan(errorOrder)
    expect(output.close.mock.invocationCallOrder[0]).toBeLessThan(errorOrder)
    expect(h.onPipelineError.mock.calls).toEqual([['track_processor_stream_error']])
    expect(atClose).toHaveReturnedWith({ kind: 'miss', reason: 'not_found' })
    expect(atError).toHaveReturnedWith(expect.objectContaining({ kind: 'miss' }))
    expect(consume(source, timestampOf(output)).kind).toBe('miss')
    expect(source.stats.hits).toBe(1)
    expectRetiredResources(h, 'abort')
  })

  test('synchronously unblocks a silent pending read and tolerates repeated dispose', async () => {
    const h = harness()
    const source = h.start()
    await h.waitForRead()
    expect(h.reader.read).toHaveBeenCalledTimes(1)
    source.dispose()
    expect(source.active).toBe(false)
    expect(h.tapped.stop).toHaveBeenCalledTimes(1)
    expect(h.reader.cancel).toHaveBeenCalledTimes(1)
    expect(h.writer.abort).toHaveBeenCalledTimes(1)
    expect(h.generator.stop).toHaveBeenCalledTimes(1)
    source.dispose()
    await source.retired
    source.dispose()
    expect(h.video.readyState).toBe('live')
    expect(h.onPipelineError).not.toHaveBeenCalled()
    expectRetiredResources(h, 'abort')
  })

  test('synchronously aborts a backpressured write before waiting for frame closure and retirement', async () => {
    const h = harness()
    const source = h.start()
    const writeStarted = h.backpressure()
    const input = new InputFrame(100000)
    await h.deliver(input)
    const output = await writeStarted
    expect(h.reader.read).toHaveBeenCalledTimes(1)
    expect(input.close).not.toHaveBeenCalled()
    expect(output.close).not.toHaveBeenCalled()
    source.dispose()
    expect(source.active).toBe(false)
    expect(h.writer.abort).toHaveBeenCalledTimes(1)
    expect(h.reader.cancel).toHaveBeenCalledTimes(1)
    expect(h.generator.stop).toHaveBeenCalledTimes(1)
    await source.retired
    expect(input.close).toHaveBeenCalledTimes(1)
    expect(output.close).toHaveBeenCalledTimes(1)
    expect(consume(source, timestampOf(output)).kind).toBe('miss')
    expect(h.onPipelineError).not.toHaveBeenCalled()
    expectRetiredResources(h, 'abort')
  })

  test('retires normally when the original video dispatches ended', async () => {
    const h = harness()
    const source = h.start()
    await h.waitForRead()
    h.video.readyState = 'ended'
    h.video.dispatchEvent(new Event('ended'))
    expect(source.active).toBe(false)
    expect(h.writer.close).toHaveBeenCalledTimes(1)
    await source.retired
    expect(h.onPipelineError).not.toHaveBeenCalled()
    expectRetiredResources(h, 'close')
  })

  test('returns null and releases pipeline-owned resources if video ends just after listener attachment', async () => {
    const h = harness({ endOnListenerAttach: true })
    const released = deferred<void>()
    h.writer.releaseLock.mockImplementation(() => { released.resolve() })
    expect(h.create()).toBeNull()
    expect(h.video.readyState).toBe('ended')
    expect(h.reader.cancel).toHaveBeenCalledTimes(1)
    expect(h.writer.close).toHaveBeenCalledTimes(1)
    await released.promise
    expect(h.reader.read).not.toHaveBeenCalled()
    expect(h.onPipelineError).not.toHaveBeenCalled()
    expectRetiredResources(h, 'close')
  })

  test.each(['ended', 'live'] as const)('retires on processor EOF while original video is %s', async readyState => {
    const h = harness()
    const source = h.start()
    h.video.readyState = readyState
    await h.deliver()
    await source.retired
    expect(source.active).toBe(false)
    expect(h.video.readyState).toBe(readyState)
    if (readyState === 'live') {
      expect(h.onPipelineError.mock.calls).toEqual([['track_processor_unexpected_eof']])
      expectRetiredResources(h, 'abort')
    } else {
      expect(h.onPipelineError).not.toHaveBeenCalled()
      expectRetiredResources(h, 'close')
    }
  })
})
