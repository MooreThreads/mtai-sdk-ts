import { Logger } from "../types"

/**
 * Microphone capture for the voice-client protocol.
 *
 * `audioInput: true` captures the default device through
 * `navigator.mediaDevices.getUserMedia` (matching the legacy DH2D audio-input
 * behavior); a provided `MediaStream` is used as-is and is never stopped by
 * this module. Captured audio is delivered to `onPcm` as mono 16-bit
 * little-endian PCM at `VOICE_INPUT_SAMPLE_RATE`, ready to follow an input
 * `audio.input.delta` control frame on the voice-client websocket.
 *
 * Rates above the target are decimated behind a windowed-sinc low-pass filter
 * with a continuous fractional sample phase, so content above the target
 * Nyquist cannot fold into the speech band. The filter and phase carry across
 * the Web Audio blocks of one capture and are discarded on rebind or release.
 */

/** Input PCM sample rate delivered to the voice client. */
export const VOICE_INPUT_SAMPLE_RATE = 16000

const PROCESSOR_BUFFER_SIZE = 4096
/** Low-pass filter support in input samples on each side of an output sample. */
const RESAMPLE_HALF_TAPS = 128
const RESAMPLE_TAPS = RESAMPLE_HALF_TAPS * 2 + 1
/** Fractional-delay kernel bank used for the filter's sample phase. */
const RESAMPLE_PHASES = 64

export type VoiceMicrophoneOptions = {
  /** `true` captures the default device; a MediaStream is used as provided. */
  audioInput: boolean | MediaStream,
  logger?: Logger,
  /** Receives mono PCM16 little-endian batches at `VOICE_INPUT_SAMPLE_RATE`. */
  onPcm: (_: Uint8Array) => void,
  /** Prepared/capturing track ended independently of explicit local release. */
  onLost?: () => void,
}

export type VoiceMicrophone = {
  /** Resolves when capture is running; rejects when capture cannot start. */
  ready: Promise<void>,
  /** Stops capture and releases resources acquired by this microphone. */
  stop: () => void | Promise<void>,
  /** Rebind a turn-owned callback without reopening capture resources. */
  setOnPcm: (_: (data: Uint8Array) => void) => void,
}

function writePcm16(view: DataView, index: number, value: number) {
  view.setInt16(index * 2, Math.round(Math.max(-1, Math.min(1, value)) * 32767), true)
}

/**
 * Legacy rate conversion for input at or below the target rate (including the
 * 16 kHz pass-through path): linear interpolation with no anti-alias filter.
 */
function encodeLinearPcm16Mono(
  samples: Float32Array,
  sampleRate: number,
  targetRate: number,
): Uint8Array {
  const ratio = targetRate / sampleRate
  const outputLength = samples.length <= 1 || ratio === 1
    ? samples.length
    : Math.floor((samples.length - 1) * ratio) + 1
  const bytes = new Uint8Array(outputLength * 2)
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < outputLength; i++) {
    const position = i / ratio
    const index = Math.floor(position)
    const next = Math.min(index + 1, samples.length - 1)
    const value = samples[index] + (samples[next] - samples[index]) * (position - index)
    writePcm16(view, i, value)
  }
  return bytes
}

type PcmRateConverter = {
  /** Converts the next capture block; empty input yields an empty batch. */
  process: (_: Float32Array) => Uint8Array,
}

/**
 * Windowed-sinc low-pass kernels for every quantized fractional sample phase.
 * Cutoff sits at the target Nyquist rate, so the speech band below it stays
 * flat while content above it is attenuated instead of folded down.
 */
function resampleKernels(cutoff: number): Float32Array[] {
  const kernels: Float32Array[] = []
  const bandwidth = 2 * cutoff
  for (let phase = 0; phase < RESAMPLE_PHASES; phase++) {
    const fraction = phase / RESAMPLE_PHASES
    const taps = new Float32Array(RESAMPLE_TAPS)
    let sum = 0
    for (let tap = 0; tap < RESAMPLE_TAPS; tap++) {
      const offset = fraction + RESAMPLE_HALF_TAPS - tap
      const angle = Math.PI * bandwidth * offset
      const sinc = offset === 0 ? 1 : Math.sin(angle) / angle
      const window = Math.abs(offset) <= RESAMPLE_HALF_TAPS
        ? 0.42
          + 0.5 * Math.cos((Math.PI * offset) / RESAMPLE_HALF_TAPS)
          + 0.08 * Math.cos((2 * Math.PI * offset) / RESAMPLE_HALF_TAPS)
        : 0
      taps[tap] = bandwidth * sinc * window
      sum += taps[tap]
    }
    // Unity DC gain per phase keeps the passband free of phase ripple.
    for (let tap = 0; tap < RESAMPLE_TAPS; tap++) taps[tap] /= sum
    kernels.push(taps)
  }
  return kernels
}

/**
 * Streaming decimator: one low-pass filter followed by sampling at a
 * continuous fractional phase. The sample phase and the filter history carry
 * across capture blocks, so block boundaries neither restart the phase nor
 * accumulate duration error. The filter's own half-length lag stays constant.
 */
function createAntiAliasResampler(sampleRate: number, targetRate: number): PcmRateConverter {
  const kernels = resampleKernels(0.5 * targetRate / sampleRate)
  const stepNum = sampleRate
  const stepDen = targetRate
  // Pre-history occupies the samples before the first output position; a zero
  // prefix only removes the startup transient, it does not shift the phase.
  let buffer = new Float32Array(RESAMPLE_HALF_TAPS)
  // Absolute phase accounting: output `m` sits at input position `m * stepNum /
  // stepDen`. Both counters are kept, so the phase of a given output depends
  // only on its index and never on how the input happened to be chunked.
  let consumed = 0
  let outputs = 0
  function position(index: number): number {
    return (index * stepNum + RESAMPLE_HALF_TAPS * stepDen - consumed * stepDen) / stepDen
  }
  function process(samples: Float32Array): Uint8Array {
    if (samples.length) {
      const extended = new Float32Array(buffer.length + samples.length)
      extended.set(buffer)
      extended.set(samples, buffer.length)
      buffer = extended
    }
    // Only emit an output whose whole filter window is already available.
    const last = buffer.length - 1 - RESAMPLE_HALF_TAPS
    const start = position(outputs)
    const count = start <= last ? Math.floor((last - start) * stepDen / stepNum) + 1 : 0
    if (!count) return new Uint8Array(0)
    const bytes = new Uint8Array(count * 2)
    const view = new DataView(bytes.buffer)
    let whole = 0
    for (let index = 0; index < count; index++) {
      const numerator = (outputs + index) * stepNum + RESAMPLE_HALF_TAPS * stepDen
        - consumed * stepDen
      whole = Math.floor(numerator / stepDen)
      const phase = Math.min(RESAMPLE_PHASES - 1,
        Math.floor(((numerator - whole * stepDen) * RESAMPLE_PHASES) / stepDen))
      const kernel = kernels[phase]
      const first = whole - RESAMPLE_HALF_TAPS
      let value = 0
      for (let tap = 0; tap < RESAMPLE_TAPS; tap++) value += buffer[first + tap] * kernel[tap]
      writePcm16(view, index, value)
    }
    outputs += count
    // Keep only the filter history the next output still needs.
    const keepFrom = Math.max(0, whole - RESAMPLE_HALF_TAPS)
    if (keepFrom > 0) {
      buffer = buffer.slice(keepFrom)
      consumed += keepFrom
    }
    return bytes
  }
  return { process }
}

/** Converter for one capture; the same-rate path is a plain PCM16 pass-through. */
function createPcmConverter(sampleRate: number, targetRate: number): PcmRateConverter {
  if (sampleRate > targetRate) return createAntiAliasResampler(sampleRate, targetRate)
  return { process: samples => encodeLinearPcm16Mono(samples, sampleRate, targetRate) }
}

/**
 * Converts Float32 samples to mono little-endian PCM16 at `targetRate`.
 * Rates above the target are low-pass filtered before decimation; rates at or
 * below it keep the existing linear-interpolation compatibility behavior.
 */
export function encodePcm16Mono(
  samples: Float32Array,
  sampleRate: number,
  targetRate: number = VOICE_INPUT_SAMPLE_RATE,
): Uint8Array {
  if (sampleRate <= targetRate) {
    return encodeLinearPcm16Mono(samples, sampleRate, targetRate)
  }
  const converter = createAntiAliasResampler(sampleRate, targetRate)
  const head = converter.process(samples)
  // Flush the filter lag with silence so one-shot conversion keeps its duration.
  const tail = converter.process(new Float32Array(RESAMPLE_HALF_TAPS))
  if (!tail.length) return head
  const bytes = new Uint8Array(head.length + tail.length)
  bytes.set(head)
  bytes.set(tail, head.length)
  return bytes
}

const BOOLEAN_SETTINGS = ['echoCancellation', 'autoGainControl', 'noiseSuppression'] as const
const NUMBER_SETTINGS = ['sampleRate', 'channelCount'] as const

/**
 * One fixed-format line of allowlisted capture settings. Device labels, IDs,
 * raw settings and exceptions never reach the log; any read failure degrades
 * that field to `unknown`. Diagnostics never affect capture readiness.
 */
function logCaptureSettings(logger: Logger | undefined, track: MediaStreamTrack | undefined,
  contextSampleRate: number) {
  if (!logger) return
  let settings: Record<string, unknown> = {}
  try {
    const observed = track?.getSettings?.()
    if (observed && typeof observed === 'object') settings = observed as Record<string, unknown>
  } catch { /* Unknown settings are reported as unknown. */ }
  const fields: string[] = []
  for (const name of BOOLEAN_SETTINGS) {
    const value = settings[name]
    fields.push(`${name}=${typeof value === 'boolean' ? value : 'unknown'}`)
  }
  for (const name of NUMBER_SETTINGS) {
    const value = settings[name]
    fields.push(`${name}=${typeof value === 'number' && Number.isFinite(value) ? value : 'unknown'}`)
  }
  fields.push(`audioContextSampleRate=${Number.isFinite(contextSampleRate) ? contextSampleRate : 'unknown'}`)
  fields.push(`outputSampleRate=${VOICE_INPUT_SAMPLE_RATE}`)
  try {
    logger.log(`voice microphone capture settings ${fields.join(' ')}`)
  } catch { /* Diagnostics must not change capture readiness or cleanup. */ }
}

export function createVoiceMicrophone(options: VoiceMicrophoneOptions): VoiceMicrophone {
  const { audioInput, logger, onPcm } = options
  let stopped = false
  let audioContext: AudioContext | undefined
  let closing: Promise<void> = Promise.resolve()
  let acquiredStream: MediaStream | undefined
  const trackCleanup: (() => void)[] = []
  let processor: ScriptProcessorNode | undefined
  let converter: PcmRateConverter | undefined
  let listener = onPcm
  function setOnPcm(callback: (data: Uint8Array) => void) {
    listener = callback
    // A rebind starts a new turn: never let the previous filter history or
    // sample phase leak into the new callback's batches.
    converter = undefined
    if (!processor) return
    const bound = listener
    processor.onaudioprocess = event => {
      if (stopped || !audioContext) return
      const rate = audioContext.sampleRate
      if (!converter) converter = createPcmConverter(rate, VOICE_INPUT_SAMPLE_RATE)
      const pcm = converter.process(event.inputBuffer.getChannelData(0))
      if (!pcm.byteLength) return
      bound(pcm)
    }
  }

  function release() {
    trackCleanup.splice(0).forEach(cleanup => cleanup())
    converter = undefined
    if (audioContext) {
      const context = audioContext
      audioContext = undefined
      closing = context.close().catch(() => undefined)
    }
    if (acquiredStream) {
      const stream = acquiredStream
      acquiredStream = undefined
      stream.getAudioTracks().forEach(track => track.stop())
    }
  }

  function stop() {
    if (!stopped) {
      stopped = true
      release()
    }
    return closing
  }

  const ready = (async () => {
    let stage = 'prerequisites'
    try {
      const AudioContextCtor = (globalThis as any).AudioContext
        ?? (globalThis as any).webkitAudioContext
      if (typeof AudioContextCtor !== 'function') {
        throw new Error('voice microphone input requires an AudioContext')
      }
      if (audioInput === false) throw new Error('microphone input disabled')
      stage = 'get_user_media'
      const stream = typeof audioInput === 'boolean'
        ? await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true }, video: false })
        : audioInput
      if (stopped) {
        if (typeof audioInput === 'boolean') {
          stream.getAudioTracks().forEach(track => track.stop())
        }
        return
      }
      if (typeof audioInput === 'boolean') {
        acquiredStream = stream
      }
      for (const track of stream.getAudioTracks()) {
        const ended = () => {
          if (stopped) return
          stop()
          options.onLost?.()
        }
        track.addEventListener?.('ended', ended)
        trackCleanup.push(() => track.removeEventListener?.('ended', ended))
      }
      stage = 'audio_graph'
      const context = new AudioContextCtor() as AudioContext
      audioContext = context
      const source = context.createMediaStreamSource(stream)
      processor = context.createScriptProcessor(PROCESSOR_BUFFER_SIZE, 1, 1)
      setOnPcm(listener)
      // A ScriptProcessorNode only runs while connected to a destination; a
      // zero-gain sink keeps the graph pumping without echoing the capture.
      const sink = context.createGain()
      sink.gain.value = 0
      source.connect(processor)
      processor.connect(sink)
      sink.connect(context.destination)
      stage = 'resume_audio_context'
      await context.resume()
      if (stopped) {
        release()
        return
      }
      logCaptureSettings(logger, stream.getAudioTracks()[0], context.sampleRate)
    } catch (error) {
      if (!stopped) {
        // Do not log arbitrary exception messages, which can include device data.
        try {
          const name = (error as { name?: string } | null)?.name
          const reason = name && ['NotAllowedError', 'NotReadableError', 'NotFoundError', 'AbortError',
            'NotSupportedError', 'InvalidStateError', 'OverconstrainedError'].includes(name) ? name : 'unknown'
          logger?.warn(`voice microphone setup failed stage=${stage} reason=${reason}`)
        } catch { /* Diagnostics must not change capture cleanup. */ }
      }
      release()
      throw error
    }
  })()

  return { ready, stop, setOnPcm }
}
