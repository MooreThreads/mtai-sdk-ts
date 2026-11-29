import type { Logger } from '../types'
import { decodeTurnStripe, TURN_STRIPE_HEIGHT, TURN_STRIPE_WIDTH, type TurnStripeDecodeResult } from './turnStripe'

/** At 25 fps, 32 pending samples cover about 1.28 s of frame arrivals. */
export const MAX_PENDING_TAGGED_FRAMES = 32
const NONCE_MODULUS = 997

export type AvatarTrackStripeSample = TurnStripeDecodeResult & {
  width: number
  height: number
  tagUs: number
  copyStartMs: number | null
  copyEndMs: number | null
  predecodeStartMs: number | null
  predecodeEndMs: number | null
}

export type AvatarTrackStripeStats = {
  hits: number
  duplicateHits: number
  misses: number
  startupMisses: number
  invalidTimestampMisses: number
  prunedSkipped: number
  evictions: number
  unsupportedFrames: number
  extractionFailures: number
  untaggedFrames: number
}

type MissReason = 'startup' | 'invalid_timestamp' | 'not_found' | 'ambiguous'
type Presentation = { presentedFrames?: number | null, rtpTimestamp?: number | null }

export type AvatarTrackConsumeOutcome =
  | { kind: 'hit', sample: AvatarTrackStripeSample }
  | { kind: 'duplicate', tagUs: number }
  | { kind: 'miss', reason: MissReason }

export interface AvatarTrackStripeSource {
  readonly stream: MediaStream
  readonly active: boolean
  readonly retired: Promise<void>
  readonly stats: AvatarTrackStripeStats
  setObserving(enabled: boolean): void
  resetPresentationTracking(): void
  consumeForFrame(mediaTimeSeconds: number | null, presentation?: Presentation): AvatarTrackConsumeOutcome
  dispose(): void
}

type StripeRect = Required<DOMRectInit>
type StripeColorSpace = { matrix?: string | null, primaries?: string | null, transfer?: string | null, fullRange?: boolean | null }
type StripeVideoFrame = Pick<VideoFrame, 'format' | 'codedWidth' | 'codedHeight' | 'displayWidth' | 'displayHeight'> & {
  visibleRect: StripeRect | null
  colorSpace?: StripeColorSpace | null
  rotation?: number
  flip?: boolean
}

function isYuv(format: VideoPixelFormat | null) {
  return format === 'I420' || format === 'I420A' || format === 'NV12'
}

function isPackedRgb(format: VideoPixelFormat | null) {
  return format === 'RGBA' || format === 'BGRA' || format === 'RGBX' || format === 'BGRX'
}

function supportedColorSpace(yuv: boolean, colorSpace?: StripeColorSpace | null) {
  const { matrix, primaries, transfer, fullRange } = colorSpace ?? {}
  if (primaries != null && primaries !== 'bt709') return false
  const srgbTransfer = transfer == null || transfer === 'iec61966-2-1'
  if (yuv) {
    // Chromium 134 Canvas2D maps these SDR YUV transfers to the same sRGB samples.
    return (matrix == null || matrix === 'bt709' || matrix === 'bt470bg' || matrix === 'smpte170m')
      && (srgbTransfer || transfer === 'bt709' || transfer === 'smpte170m')
  }
  return (matrix == null || matrix === 'rgb') && srgbTransfer && fullRange !== false
}

export function validateStripeVideoFrame(frame: StripeVideoFrame): StripeRect | null {
  const { format, codedWidth, codedHeight, displayWidth, displayHeight, visibleRect: vr } = frame
  const yuv = isYuv(format)
  if ((!yuv && !isPackedRgb(format)) || (frame.rotation ?? 0) !== 0 || frame.flip) return null
  if (![codedWidth, codedHeight, displayWidth, displayHeight].every(size => Number.isInteger(size) && size > 0)) return null
  if (!vr) return null
  const { x, y, width, height } = vr
  if (![x, y, width, height].every(Number.isInteger) || x < 0 || y < 0 || width < TURN_STRIPE_WIDTH || height < TURN_STRIPE_HEIGHT
      || x + width > codedWidth || y + height > codedHeight || width !== displayWidth || height !== displayHeight) return null
  if (yuv && (x % 2 !== 0 || y % 2 !== 0 || width % 2 !== 0)) return null
  if (!supportedColorSpace(yuv, frame.colorSpace)) return null
  return { x, y, width, height: TURN_STRIPE_HEIGHT }
}

function validPlane(plane: PlaneLayout | undefined, rows: number, rowBytes: number, length: number): plane is PlaneLayout {
  return !!plane && Number.isInteger(plane.offset) && plane.offset >= 0
    && Number.isInteger(plane.stride) && plane.stride >= rowBytes && rows > 0
    && plane.offset + (rows - 1) * plane.stride + rowBytes <= length
}

function roundChannel(value: number) {
  return Math.max(0, Math.min(255, Math.round(value)))
}

export function extractStripeLumaFromPlanes(
  format: VideoPixelFormat | null, raw: Uint8Array, layout: readonly PlaneLayout[], width: number, height: number,
  colorSpace: StripeColorSpace | null | undefined, outLuma: Float32Array | Float64Array,
): boolean {
  if (!Number.isInteger(width) || width < TURN_STRIPE_WIDTH || height !== TURN_STRIPE_HEIGHT
      || outLuma.length < width * height || !Array.isArray(layout)) return false
  const [first, uv, separateV, alpha] = layout
  if (isPackedRgb(format)) {
    if (!validPlane(first, height, width * 4, raw.byteLength) || !supportedColorSpace(false, colorSpace)) return false
    const hasAlpha = format === 'RGBA' || format === 'BGRA'
    for (let y = 0; y < height; y++) {
      const row = first.offset + y * first.stride
      for (let x = 0; x < width; x++) {
        const i = row + x * 4
        if (hasAlpha && raw[i + 3] !== 255) return false
        // Both packed byte orders have the same RGB mean.
        outLuma[y * width + x] = (raw[i] + raw[i + 1] + raw[i + 2]) / 3
      }
    }
    return true
  }
  if (!isYuv(format) || width % 2 || height % 2 || !supportedColorSpace(true, colorSpace)) return false
  const interleaved = format === 'NV12'
  if (!validPlane(first, height, width, raw.byteLength)
      || !validPlane(uv, height / 2, interleaved ? width : width / 2, raw.byteLength)
      || (!interleaved && !validPlane(separateV, height / 2, width / 2, raw.byteLength))
      || (format === 'I420A' && !validPlane(alpha, height, width, raw.byteLength))) return false

  const bt601 = colorSpace?.matrix === 'bt470bg' || colorSpace?.matrix === 'smpte170m'
  const kr = bt601 ? 0.299 : 0.2126, kb = bt601 ? 0.114 : 0.0722, kg = 1 - kr - kb
  const fullRange = colorSpace?.fullRange === true
  const yOffset = fullRange ? 0 : 16, yScale = fullRange ? 1 : 255 / 219
  const chromaScale = fullRange ? 1 : 255 / 224
  const redV = 2 * (1 - kr) * chromaScale, blueU = 2 * (1 - kb) * chromaScale
  const greenU = kb * blueU / kg, greenV = kr * redV / kg
  const alphaPlane = format === 'I420A' ? alpha : undefined
  const v = interleaved ? uv : separateV
  for (let y = 0; y < height; y++) {
    const yRow = first.offset + y * first.stride
    const uvRow = uv.offset + (y >> 1) * uv.stride
    const vRow = v.offset + (y >> 1) * v.stride + (interleaved ? 1 : 0)
    const alphaRow = alphaPlane ? alphaPlane.offset + y * alphaPlane.stride : 0
    for (let x = 0; x < width; x++) {
      if (alphaPlane && raw[alphaRow + x] !== 255) return false
      const chromaX = interleaved ? x - (x % 2) : x >> 1
      const uSample = raw[uvRow + chromaX] - 128, vSample = raw[vRow + chromaX] - 128
      const luma = (raw[yRow + x] - yOffset) * yScale
      const r = roundChannel(luma + redV * vSample)
      const g = roundChannel(luma - greenU * uSample - greenV * vSample)
      const b = roundChannel(luma + blueU * uSample)
      outLuma[y * width + x] = (r + g + b) / 3
    }
  }
  return true
}

type TrackProcessor = { readable: ReadableStream<VideoFrame> }
type TrackGenerator = MediaStreamTrack & { writable: WritableStream<VideoFrame> }
type TeardownMode = 'dispose' | 'ended' | 'error'

export function timingNowOrNull(): number | null {
  try {
    const now = globalThis.performance?.now?.()
    return typeof now === 'number' && Number.isFinite(now) ? now : null
  } catch { return null }
}

export function createAvatarStripeTrackPipeline({ rawStream, videoTrack, audioTrack, logger, onPipelineError }: {
  rawStream: MediaStream
  videoTrack?: MediaStreamTrack
  audioTrack?: MediaStreamTrack
  logger?: Logger
  onPipelineError: (reason: string) => void
}): AvatarTrackStripeSource | null {
  const { MediaStreamTrackProcessor, MediaStreamTrackGenerator } = globalThis as typeof globalThis & {
    MediaStreamTrackProcessor?: new (options: { track: MediaStreamTrack }) => TrackProcessor
    MediaStreamTrackGenerator?: new (options: { kind: 'video' }) => TrackGenerator
  }
  if (typeof MediaStreamTrackProcessor !== 'function' || typeof MediaStreamTrackGenerator !== 'function'
      || typeof VideoFrame !== 'function' || typeof MediaStream !== 'function') return null
  const rawVideoTrack = videoTrack ?? rawStream.getVideoTracks()[0]
  if (!rawVideoTrack || rawVideoTrack.readyState !== 'live' || typeof rawVideoTrack.clone !== 'function') return null

  let tappedTrack: MediaStreamTrack | undefined, generator: TrackGenerator | undefined
  let reader: ReadableStreamDefaultReader<VideoFrame> | undefined, writer: WritableStreamDefaultWriter<VideoFrame> | undefined
  let readerCancel: Promise<void> | undefined, writerClose: Promise<void> | undefined
  let disposed = false, observing = false, observeEpoch = 0, startupPhase = true
  let lastPresented: (Required<Presentation> & { tagUs: number }) | undefined
  // Match Canvas luma precision when mixed pixels average to the cell threshold.
  let rawBuf = new Uint8Array(0), lumaBuf = new Float64Array(0)
  const pendingByTag = new Map<number, AvatarTrackStripeSample>()
  const stats: AvatarTrackStripeStats = {
    hits: 0, duplicateHits: 0, misses: 0, startupMisses: 0, invalidTimestampMisses: 0,
    prunedSkipped: 0, evictions: 0, unsupportedFrames: 0, extractionFailures: 0, untaggedFrames: 0,
  }
  const baseNonce = Math.floor(Math.random() * NONCE_MODULUS)
  let seq = 0, lastTaggedMs = -1

  function resetPresentationTracking() {
    startupPhase = true
    lastPresented = undefined
  }
  function setObserving(enabled: boolean) {
    if (disposed) return
    if (enabled !== observing) {
      observing = enabled
      observeEpoch++
      if (!enabled) pendingByTag.clear()
    }
    resetPresentationTracking()
  }
  function recordMiss(reason: Exclude<MissReason, 'startup'>): AvatarTrackConsumeOutcome {
    if (startupPhase) {
      stats.startupMisses++
      return { kind: 'miss', reason: 'startup' }
    }
    if (reason === 'invalid_timestamp') stats.invalidTimestampMisses++
    else stats.misses++
    return { kind: 'miss', reason }
  }
  function consumeForFrame(mediaTimeSeconds: number | null, presentation?: Presentation): AvatarTrackConsumeOutcome {
    if (typeof mediaTimeSeconds !== 'number' || !Number.isFinite(mediaTimeSeconds) || mediaTimeSeconds <= 0) return recordMiss('invalid_timestamp')
    const mediaTimeUs = mediaTimeSeconds * 1_000_000
    const tagUs = Math.round(mediaTimeUs)
    if (!Number.isSafeInteger(tagUs) || Math.abs(mediaTimeUs - tagUs) > 1e-3 || tagUs % 1000 === 0) return recordMiss('invalid_timestamp')
    const { presentedFrames = null, rtpTimestamp = null } = presentation ?? {}
    if (lastPresented?.tagUs === tagUs) {
      if (presentedFrames !== null && presentedFrames === lastPresented.presentedFrames) {
        stats.duplicateHits++
        return { kind: 'duplicate', tagUs }
      }
      return recordMiss('ambiguous')
    }
    if (rtpTimestamp !== null && lastPresented?.rtpTimestamp === rtpTimestamp) return recordMiss('ambiguous')
    const sample = pendingByTag.get(tagUs)
    if (!sample) return recordMiss('not_found')
    for (const key of pendingByTag.keys()) {
      if (key >= tagUs) break
      pendingByTag.delete(key)
      stats.prunedSkipped++
    }
    pendingByTag.delete(tagUs)
    startupPhase = false
    lastPresented = { tagUs, presentedFrames, rtpTimestamp }
    stats.hits++
    return { kind: 'hit', sample }
  }
  function allocateTagUs(timestamp: number): number | null {
    if (typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp >= 0) {
      const origMs = Math.floor(timestamp / 1000)
      if (origMs > lastTaggedMs && origMs * 1000 + NONCE_MODULUS <= Number.MAX_SAFE_INTEGER) {
        const nonce = ((baseNonce + seq) % NONCE_MODULUS) + 1
        if (seq >= NONCE_MODULUS) {
          // A long run without cacheable frames can leave a sample from a previous nonce cycle pending.
          for (const key of pendingByTag.keys()) if (key % 1000 === nonce) pendingByTag.delete(key)
        }
        seq++
        lastTaggedMs = origMs
        return origMs * 1000 + nonce
      }
    }
    stats.untaggedFrames++
    return null
  }
  function insertPendingSample(sample: AvatarTrackStripeSample) {
    const oldest = pendingByTag.keys().next()
    if (pendingByTag.size >= MAX_PENDING_TAGGED_FRAMES && !oldest.done) {
      pendingByTag.delete(oldest.value)
      stats.evictions++
    }
    pendingByTag.set(sample.tagUs, sample)
  }

  const onEnded = () => teardown('ended')
  function teardown(mode: TeardownMode) {
    if (disposed) return
    disposed = true
    observing = false
    observeEpoch++
    pendingByTag.clear()
    resetPresentationTracking()
    rawVideoTrack.removeEventListener('ended', onEnded)
    // Close the tap and generator now so pending reads and writes can settle before the pump is joined.
    try { tappedTrack?.stop() } catch { /* continue releasing owned resources */ }
    try { readerCancel = reader?.cancel().catch(() => undefined) } catch { /* already closed */ }
    try { writerClose = (mode === 'ended' ? writer?.close() : writer?.abort(new Error(mode)))?.catch(() => undefined) } catch { /* already closed */ }
    try { generator?.stop() } catch { /* already stopped */ }
  }
  async function finalize() {
    await Promise.allSettled([readerCancel, writerClose])
    try { reader?.releaseLock() } catch { /* already released */ }
    try { writer?.releaseLock() } catch { /* already released */ }
    rawBuf = new Uint8Array(0)
    lumaBuf = new Float64Array(0)
  }
  function triggerFatalError(reason: string) {
    teardown('error')
    try { onPipelineError(reason) } catch {
      try { logger?.error('avatar track pipeline recovery failed', reason) } catch { /* isolated */ }
    }
  }

  async function capture(vf: VideoFrame, tagUs: number, captureEpoch: number): Promise<AvatarTrackStripeSample | null> {
    try {
      const rect = validateStripeVideoFrame(vf)
      if (!rect) {
        stats.unsupportedFrames++
        return null
      }
      const size = vf.allocationSize({ rect })
      if (rawBuf.byteLength < size) rawBuf = new Uint8Array(size)
      const copyView = rawBuf.subarray(0, size)
      const copyStartMs = timingNowOrNull()
      const layout = await vf.copyTo(copyView, { rect })
      const copyEndMs = timingNowOrNull()
      if (disposed || !observing || captureEpoch !== observeEpoch) return null
      const predecodeStartMs = timingNowOrNull()
      const { width, height } = rect
      const pixelCount = width * height
      if (lumaBuf.length < pixelCount) lumaBuf = new Float64Array(pixelCount)
      if (!extractStripeLumaFromPlanes(vf.format, copyView, layout, width, height, vf.colorSpace, lumaBuf)) {
        stats.unsupportedFrames++
        return null
      }
      const decoded = decodeTurnStripe(lumaBuf.subarray(0, pixelCount), width)
      const predecodeEndMs = timingNowOrNull()
      return { ...decoded, width, height, tagUs, copyStartMs, copyEndMs, predecodeStartMs, predecodeEndMs }
    } catch {
      stats.extractionFailures++
      return null
    }
  }
  async function pump(input: ReadableStreamDefaultReader<VideoFrame>, output: WritableStreamDefaultWriter<VideoFrame>) {
    try {
      // The native processor defaults to a one-frame queue, so unread frames may drop upstream.
      while (!disposed) {
        const { value: vf, done } = await input.read()
        if (done || !vf) {
          vf?.close()
          if (!disposed) {
            if (rawVideoTrack.readyState === 'live') triggerFatalError('track_processor_unexpected_eof')
            else teardown('ended')
          }
          break
        }
        try {
          if (disposed) break
          const timestamp = vf.timestamp
          const tagUs = allocateTagUs(timestamp)
          const captureEpoch = observeEpoch
          const sample = tagUs !== null && observing ? await capture(vf, tagUs, captureEpoch) : null
          if (disposed) break
          if (tagUs === null && typeof timestamp === 'number' && Number.isFinite(timestamp)) {
            const lo = Math.floor(timestamp - 1), hi = Math.ceil(timestamp + 1)
            const firstRemainder = ((lo % 1000) + 1000) % 1000
            // Whole-millisecond shifts preserve the remainder, including windows that wrap at 1000.
            for (const key of pendingByTag.keys()) {
              const remainder = ((key % 1000) + 1000) % 1000
              if ((remainder - firstRemainder + 1000) % 1000 <= hi - lo) pendingByTag.delete(key)
            }
          }
          const forwarded = tagUs !== null ? new VideoFrame(vf, { timestamp: tagUs }) : vf.clone()
          let published = false
          try {
            if (sample && !disposed && observing && captureEpoch === observeEpoch) {
              insertPendingSample(sample)
              published = true
            }
            await output.write(forwarded)
          } catch (error) {
            if (published && sample) pendingByTag.delete(sample.tagUs)
            throw error
          } finally {
            forwarded.close()
          }
        } finally {
          vf.close()
        }
      }
    } catch {
      if (!disposed) triggerFatalError('track_processor_stream_error')
    } finally {
      await finalize()
    }
  }

  try {
    tappedTrack = rawVideoTrack.clone()
    const processor = new MediaStreamTrackProcessor({ track: tappedTrack })
    generator = new MediaStreamTrackGenerator({ kind: 'video' })
    const input = reader = processor.readable.getReader()
    const output = writer = generator.writable.getWriter()
    const audioTracks = audioTrack ? [audioTrack] : rawStream.getAudioTracks()
    const stream = new MediaStream([generator, ...audioTracks])
    rawVideoTrack.addEventListener('ended', onEnded)
    if (disposed || rawVideoTrack.readyState !== 'live') {
      teardown('ended')
      void finalize()
      return null
    }
    const retired = Promise.resolve().then(() => pump(input, output))
    return { stream, get active() { return !disposed }, retired, stats, setObserving, resetPresentationTracking, consumeForFrame, dispose: () => teardown('dispose') }
  } catch {
    teardown('dispose')
    void finalize()
    return null
  }
}
