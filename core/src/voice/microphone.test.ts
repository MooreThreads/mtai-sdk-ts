import { createLogger } from '../log'
import {
  createVoiceMicrophone,
  encodePcm16Mono,
  VOICE_INPUT_SAMPLE_RATE,
} from './microphone'

class FakeMediaStream {
  static instances: FakeMediaStream[] = []
  readonly audioTracks: { stop: jest.Mock, getSettings?: () => any }[]
  constructor(track: { stop: jest.Mock, getSettings?: () => any } = { stop: jest.fn() }) {
    this.audioTracks = [track]
    FakeMediaStream.instances.push(this)
  }
  getAudioTracks() {
    return this.audioTracks
  }
}

function sine(sampleRate: number, frequency: number, length: number, amplitude: number): Float32Array {
  const samples = new Float32Array(length)
  for (let index = 0; index < length; index++) {
    samples[index] = amplitude * Math.sin((2 * Math.PI * frequency * index) / sampleRate)
  }
  return samples
}

function decodePcm(bytes: Uint8Array): Float32Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const samples = new Float32Array(bytes.byteLength / 2)
  for (let index = 0; index < samples.length; index++) samples[index] = view.getInt16(index * 2, true) / 32767
  return samples
}

/** Single-bin DFT amplitude, ignoring the filter's edge transients. */
function toneAmplitude(samples: Float32Array, sampleRate: number, frequency: number): number {
  const trimmed = samples.subarray(1000, samples.length - 1000)
  const coefficient = 2 * Math.cos((2 * Math.PI * frequency) / sampleRate)
  let previous = 0
  let current = 0
  for (let index = 0; index < trimmed.length; index++) {
    const next = trimmed[index] + coefficient * current - previous
    previous = current
    current = next
  }
  const power = current * current + previous * previous - coefficient * current * previous
  return (2 * Math.sqrt(Math.max(0, power))) / trimmed.length
}

function concatenate(batches: Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(batches.reduce((total, batch) => total + batch.byteLength, 0))
  let offset = 0
  for (const batch of batches) {
    bytes.set(batch, offset)
    offset += batch.byteLength
  }
  return bytes
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = []
  readonly sampleRate: number
  state: 'running' | 'closed' = 'running'
  closed = false
  source: { connect: jest.Mock; disconnect: jest.Mock } | undefined
  processor: {
    bufferSize: number
    onaudioprocess: ((event: any) => void) | undefined
    connect: jest.Mock
    disconnect: jest.Mock
  } | undefined
  gain: { gain: { value: number }; connect: jest.Mock; disconnect: jest.Mock } | undefined
  readonly destination = {}
  constructor(sampleRate = VOICE_INPUT_SAMPLE_RATE) {
    this.sampleRate = sampleRate
    FakeAudioContext.instances.push(this)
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
  async resume() {
    this.state = 'running'
  }
  async close() {
    this.closed = true
    this.state = 'closed'
  }
}

function stubGlobals(options: { sampleRate?: number, getUserMedia?: jest.Mock } = {}) {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const originalAudioContext = (globalThis as any).AudioContext
  const getUserMedia = options.getUserMedia ?? jest.fn(async () => new FakeMediaStream())
  Object.defineProperty(globalThis, 'navigator', {
    value: { mediaDevices: { getUserMedia } },
    writable: true,
    configurable: true,
  })
  const sampleRate = options.sampleRate ?? VOICE_INPUT_SAMPLE_RATE
  Object.defineProperty(globalThis, 'AudioContext', {
    value: class extends FakeAudioContext {
      constructor() {
        super(sampleRate)
      }
    },
    writable: true,
    configurable: true,
  })
  return {
    getUserMedia,
    restore: () => {
      if (originalNavigator) {
        Object.defineProperty(globalThis, 'navigator', originalNavigator)
      }
      (globalThis as any).AudioContext = originalAudioContext
    },
  }
}

function triggerAudio(samples: Float32Array) {
  const context = FakeAudioContext.instances[FakeAudioContext.instances.length - 1]
  context.processor!.onaudioprocess!({
    inputBuffer: { getChannelData: () => samples },
  })
}

describe('encodePcm16Mono', () => {
  test('passes samples through at the target rate as little-endian PCM16', () => {
    const bytes = encodePcm16Mono(new Float32Array([0, 0.5, -0.5, 1]), VOICE_INPUT_SAMPLE_RATE)
    expect(Array.from(bytes)).toEqual([0, 0, 0, 0x40, 0x01, 0xc0, 0xff, 0x7f])
  })

  test('clamps out-of-range samples', () => {
    const bytes = encodePcm16Mono(new Float32Array([2, -2]), VOICE_INPUT_SAMPLE_RATE)
    expect(Array.from(bytes)).toEqual([0xff, 0x7f, 0x01, 0x80])
  })

  test('decimation keeps the speech band with its original level', () => {
    const bytes = encodePcm16Mono(sine(48000, 1000, 48000, 0.5), 48000)
    const samples = decodePcm(bytes)
    expect(samples.length).toBe(16000)
    expect(toneAmplitude(samples, 16000, 1000)).toBeGreaterThan(0.48)
    expect(toneAmplitude(samples, 16000, 1000)).toBeLessThan(0.52)
  })

  test('decimation rejects content above the target Nyquist band instead of folding it down', () => {
    // 10 kHz at 48 kHz input would alias onto 6 kHz at 16 kHz without a
    // pre-decimation low-pass filter.
    const samples = decodePcm(encodePcm16Mono(sine(48000, 10000, 48000, 0.5), 48000))
    expect(toneAmplitude(samples, 16000, 6000)).toBeLessThan(0.005)
  })

  test('keeps linear interpolation compatibility below the target rate', () => {
    const bytes = encodePcm16Mono(new Float32Array([0, 0.5, 0.5, 0.5, 0.5, 0.5]), 8000)
    expect(bytes.byteLength).toBe(22)
    expect(Array.from(bytes.slice(0, 4))).toEqual([0, 0, 0, 0x20])
  })

  test('handles empty batches', () => {
    expect(encodePcm16Mono(new Float32Array(0), VOICE_INPUT_SAMPLE_RATE).byteLength).toBe(0)
  })
})

describe('createVoiceMicrophone', () => {
  beforeEach(() => {
    FakeMediaStream.instances = []
    FakeAudioContext.instances = []
  })

  test('captures the default device through getUserMedia', async () => {
    const globals = stubGlobals()
    try {
      const microphone = createVoiceMicrophone({ audioInput: true, onPcm: () => undefined })
      await microphone.ready
      expect(globals.getUserMedia).toHaveBeenCalledWith({ audio: { echoCancellation: true }, video: false })
      expect(FakeAudioContext.instances.length).toBe(1)
    } finally {
      globals.restore()
    }
  })

  test('uses a provided MediaStream without getUserMedia and without stopping its tracks', async () => {
    const globals = stubGlobals()
    try {
      const stream = new FakeMediaStream()
      const microphone = createVoiceMicrophone({ audioInput: stream as unknown as MediaStream, onPcm: () => undefined })
      await microphone.ready
      expect(globals.getUserMedia).not.toHaveBeenCalled()
      microphone.stop()
      expect(stream.audioTracks[0].stop).not.toHaveBeenCalled()
      expect(FakeAudioContext.instances[0].closed).toBe(true)
    } finally {
      globals.restore()
    }
  })

  test('wires the capture graph through a zero-gain sink', async () => {
    const globals = stubGlobals()
    try {
      const microphone = createVoiceMicrophone({ audioInput: true, onPcm: () => undefined })
      await microphone.ready
      const context = FakeAudioContext.instances[0]
      expect(context.processor!.bufferSize).toBeGreaterThan(0)
      expect(context.source!.connect).toHaveBeenCalledWith(context.processor)
      expect(context.processor!.connect).toHaveBeenCalledWith(context.gain)
      expect(context.gain!.gain.value).toBe(0)
      expect(context.gain!.connect).toHaveBeenCalledWith(context.destination)
    } finally {
      globals.restore()
    }
  })

  test('delivers PCM batches from audio processing callbacks', async () => {
    const globals = stubGlobals()
    try {
      const batches: Uint8Array[] = []
      const microphone = createVoiceMicrophone({ audioInput: true, onPcm: pcm => batches.push(pcm) })
      await microphone.ready
      triggerAudio(new Float32Array([0, 0.5, -0.5, 1]))
      expect(batches.length).toBe(1)
      expect(Array.from(batches[0])).toEqual([0, 0, 0, 0x40, 0x01, 0xc0, 0xff, 0x7f])
    } finally {
      globals.restore()
    }
  })

  test('stop closes the context, releases the acquired stream, and gates further batches', async () => {
    const globals = stubGlobals()
    try {
      const batches: Uint8Array[] = []
      const microphone = createVoiceMicrophone({ audioInput: true, onPcm: pcm => batches.push(pcm) })
      await microphone.ready
      const stream = FakeMediaStream.instances[0]
      microphone.stop()
      triggerAudio(new Float32Array([0.5]))
      expect(batches.length).toBe(0)
      expect(stream.audioTracks[0].stop).toHaveBeenCalled()
      expect(FakeAudioContext.instances[0].closed).toBe(true)
      microphone.stop()
    } finally {
      globals.restore()
    }
  })

  test('stop during acquisition releases the stream once getUserMedia resolves', async () => {
    let resolveGetUserMedia: ((stream: MediaStream) => void) | undefined
    const getUserMedia = jest.fn(() => new Promise<MediaStream>(resolve => {
      resolveGetUserMedia = resolve
    }))
    const globals = stubGlobals({ getUserMedia })
    try {
      const microphone = createVoiceMicrophone({ audioInput: true, onPcm: () => undefined })
      microphone.stop()
      const stream = new FakeMediaStream()
      resolveGetUserMedia!(stream as unknown as MediaStream)
      await microphone.ready
      expect(stream.audioTracks[0].stop).toHaveBeenCalled()
      expect(FakeAudioContext.instances.length).toBe(0)
    } finally {
      globals.restore()
    }
  })

  test('ready rejects when the AudioContext is unavailable', async () => {
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const originalAudioContext = (globalThis as any).AudioContext
    Object.defineProperty(globalThis, 'navigator', {
      value: { mediaDevices: { getUserMedia: async () => new FakeMediaStream() } },
      writable: true,
      configurable: true,
    })
    delete (globalThis as any).AudioContext
    delete (globalThis as any).webkitAudioContext
    try {
      const microphone = createVoiceMicrophone({ audioInput: true, onPcm: () => undefined })
      await expect(microphone.ready).rejects.toThrow('AudioContext')
    } finally {
      (globalThis as any).AudioContext = originalAudioContext
      if (originalNavigator) {
        Object.defineProperty(globalThis, 'navigator', originalNavigator)
      }
    }
  })

  test('ready rejects when getUserMedia fails and reports only the sanitized acquisition stage', async () => {
    const error = new Error('private device details')
    error.name = 'NotReadableError'
    const globals = stubGlobals({ getUserMedia: jest.fn(async () => { throw error }) })
    const warn = jest.fn()
    const logger = createLogger({ ...console, warn })
    try {
      const microphone = createVoiceMicrophone({ audioInput: true, logger, onPcm: () => undefined })
      await expect(microphone.ready).rejects.toBe(error)
      expect(warn.mock.calls).toEqual([['voice microphone setup failed stage=get_user_media reason=NotReadableError']])
    } finally {
      globals.restore()
    }
  })

  test('failed Web Audio resume reports a different stage and releases the acquired stream', async () => {
    const globals = stubGlobals()
    const error = new Error('private context details')
    error.name = 'UnexpectedDeviceSpecificName'
    const resume = jest.spyOn(FakeAudioContext.prototype, 'resume').mockRejectedValue(error)
    const warn = jest.fn()
    const logger = createLogger({ ...console, warn })
    try {
      const microphone = createVoiceMicrophone({ audioInput: true, logger, onPcm: () => undefined })
      await expect(microphone.ready).rejects.toBe(error)
      expect(warn.mock.calls).toEqual([['voice microphone setup failed stage=resume_audio_context reason=unknown']])
      expect(FakeMediaStream.instances[0].audioTracks[0].stop).toHaveBeenCalled()
      expect(FakeAudioContext.instances[0].closed).toBe(true)
    } finally {
      resume.mockRestore()
      globals.restore()
    }
  })
  test('block-split capture matches one block at 44.1 kHz and keeps the duration', async () => {
    const globals = stubGlobals({ sampleRate: 44100 })
    try {
      const audio = sine(44100, 1000, 44100, 0.5)
      const whole: Uint8Array[] = []
      const wholeMic = createVoiceMicrophone({ audioInput: true, onPcm: pcm => whole.push(pcm) })
      await wholeMic.ready
      triggerAudio(audio)
      wholeMic.stop()
      const split: Uint8Array[] = []
      const splitMic = createVoiceMicrophone({ audioInput: true, onPcm: pcm => split.push(pcm) })
      await splitMic.ready
      for (let offset = 0, size = 999; offset < audio.length; offset += size, size = (size * 7) % 5000 + 17) {
        triggerAudio(audio.slice(offset, offset + size))
      }
      splitMic.stop()
      const together = concatenate(whole)
      // The anti-alias window withholds a fixed few-millisecond tail, never a
      // growing amount: 44.1 kHz -> 16 kHz input duration is preserved.
      expect(together.byteLength).toBeLessThanOrEqual(16000 * 2)
      expect(together.byteLength).toBeGreaterThanOrEqual(16000 * 2 - 100)
      expect(Array.from(concatenate(split))).toEqual(Array.from(together))
    } finally {
      globals.restore()
    }
  })

  test('rebinding the callback discards the previous filter history and phase', async () => {
    const globals = stubGlobals({ sampleRate: 48000 })
    try {
      const audio = sine(48000, 1000, 4096, 0.5)
      const before: Uint8Array[] = []
      const after: Uint8Array[] = []
      const microphone = createVoiceMicrophone({ audioInput: true, onPcm: pcm => before.push(pcm) })
      await microphone.ready
      triggerAudio(audio)
      microphone.setOnPcm(pcm => after.push(pcm))
      triggerAudio(audio)
      microphone.stop()
      expect(before.length).toBe(1)
      expect(after.length).toBe(1)
      expect(Array.from(after[0])).toEqual(Array.from(before[0]))
    } finally {
      globals.restore()
    }
  })

  test('logs one allowlisted capture settings line for a successful preparation', async () => {
    const stream = new FakeMediaStream({
      stop: jest.fn(),
      getSettings: () => ({
        echoCancellation: true, autoGainControl: false, noiseSuppression: true,
        sampleRate: 48000, channelCount: 1,
        deviceId: 'private-device', groupId: 'private-group', label: 'Private Microphone',
      }),
    })
    const globals = stubGlobals({ sampleRate: 48000, getUserMedia: jest.fn(async () => stream) })
    const log = jest.fn()
    try {
      const microphone = createVoiceMicrophone({
        audioInput: true, logger: createLogger({ ...console, log }), onPcm: () => undefined,
      })
      await microphone.ready
      expect(log).toHaveBeenCalledTimes(1)
      const [line] = log.mock.calls[0] as [string]
      expect(line).toBe('voice microphone capture settings echoCancellation=true autoGainControl=false'
        + ' noiseSuppression=true sampleRate=48000 channelCount=1'
        + ' audioContextSampleRate=48000 outputSampleRate=16000')
      expect(line).not.toMatch(/private/i)
    } finally {
      globals.restore()
    }
  })

  test('reports unavailable track settings as unknown and still prepares capture', async () => {
    const globals = stubGlobals({ sampleRate: 48000 })
    const log = jest.fn()
    try {
      const microphone = createVoiceMicrophone({
        audioInput: true, logger: createLogger({ ...console, log }), onPcm: () => undefined,
      })
      await microphone.ready
      expect(log.mock.calls).toEqual([['voice microphone capture settings'
        + ' echoCancellation=unknown autoGainControl=unknown noiseSuppression=unknown'
        + ' sampleRate=unknown channelCount=unknown audioContextSampleRate=48000 outputSampleRate=16000']])
    } finally {
      globals.restore()
    }
  })

  test('settings or logger failures cannot change capture readiness or cleanup', async () => {
    const stream = new FakeMediaStream({
      stop: jest.fn(),
      getSettings: () => { throw new Error('private settings failure') },
    })
    const globals = stubGlobals({ getUserMedia: jest.fn(async () => stream) })
    const log = jest.fn(() => { throw new Error('private logger failure') })
    const batches: Uint8Array[] = []
    try {
      const microphone = createVoiceMicrophone({
        audioInput: true, logger: createLogger({ ...console, log }), onPcm: pcm => batches.push(pcm),
      })
      await expect(microphone.ready).resolves.toBeUndefined()
      triggerAudio(new Float32Array([0, 0.5]))
      expect(batches.length).toBe(1)
      microphone.stop()
      expect(stream.audioTracks[0].stop).toHaveBeenCalled()
      expect(FakeAudioContext.instances[0].closed).toBe(true)
    } finally {
      globals.restore()
    }
  })
})

test('prepared track loss notifies and cleans up; explicit stop removes the listener', async () => {
  const stream = new FakeMediaStream()
  let ended!: () => void
  const track = stream.audioTracks[0] as any
  track.addEventListener = jest.fn((name: string, callback: () => void) => { ended = callback })
  track.removeEventListener = jest.fn()
  const globals = stubGlobals({ getUserMedia: jest.fn(async () => stream) })
  const onLost = jest.fn()
  try {
    const mic = createVoiceMicrophone({ audioInput: true, onPcm() {}, onLost })
    await mic.ready
    ended()
    expect(onLost).toHaveBeenCalledTimes(1)
    expect(track.stop).toHaveBeenCalledTimes(1)
    expect(track.removeEventListener).toHaveBeenCalledWith('ended', ended)
    ended()
    expect(onLost).toHaveBeenCalledTimes(1)
  } finally { globals.restore() }
})
