import { parentPort, workerData } from 'node:worker_threads'
import type { AvatarNative, ConnectionEvent, NativeConnection, NativePlayback } from './attachmentRuntime'
import { decodeLocalMedia, encodeLocalMedia, type AttachmentKey } from '../voice/localMediaProtocol'

export interface TimelineStart { socketPath: string, nativeAddonPath: string, target: AttachmentKey, token: string }
export type TimelineCommand = { type: 'accept', allocation: bigint } | { type: 'control', wire: Uint8Array } | { type: 'close' }
export type TimelineNotice = { type: 'layout' | 'picture', wire: Uint8Array } | { type: 'attached' } | { type: 'closed', drained: boolean }
  | { type: 'position', samplePosition: bigint, observedNs: bigint, valid: boolean } | { type: 'failed' | 'closeFailed', message: string }

const port = parentPort!
const start: TimelineStart = workerData
const native: AvatarNative = require(start.nativeAddonPath)
const layouts: Buffer[] = []
const post = (event: TimelineNotice) => port.postMessage(event)
let connection: NativeConnection | undefined, playback: NativePlayback | undefined
let closing = false, retiring = false, failed = false, peerEnded = false
let graceful = false, abort: Promise<void> | undefined

function fail(error: unknown) {
  if (!closing && !failed) {
    failed = true
    post({ type: 'failed', message: error instanceof Error ? error.message : String(error) })
  }
}
function receive(event: ConnectionEvent) {
  if (closing || failed) return
  try {
    switch (event.type) {
      case 'layout': {
        const wire = Buffer.from(event.wire)
        const layout = decodeLocalMedia(wire, 3)
        if (layout.kind !== 'layout' || !connection?.offerAllocation) throw new Error('invalid timeline layout')
        connection.offerAllocation(start.token, layout.allocation)
        layouts.push(wire)
        if (layouts.length === 2) {
          playback = native.createPlayback([layouts[0], layouts[1]], audioEvent => {
            if (closing || failed) return
            try {
              if (audioEvent.type === 'audioReady') {
                for (const item of layouts) post({ type: 'layout', wire: item })
              } else if (audioEvent.type === 'outputPosition') {
                const { samplePosition, observedNs, valid } = audioEvent
                if (typeof samplePosition !== 'bigint' || typeof observedNs !== 'bigint' || typeof valid !== 'boolean')
                  throw new Error('invalid timeline output observation')
                // A live producer still needs the device position after EOS.
                if (!peerEnded) connection!.sendControl(Buffer.from(encodeLocalMedia({ kind: 'outputPosition', target: start.target, samplePosition, observedNs, valid }, 3)))
                post({ type: 'position', samplePosition, observedNs, valid })
              } else if (audioEvent.type === 'failed') fail(audioEvent.message ?? 'avatar audio failed')
              else if (audioEvent.type === 'drained') {
                // All pictures were returned before EOS. Only the device can finish normal playback.
                void retire(true)
              }
            } catch (error) { fail(error) }
          }, 3)
        }
        break
      }
      case 'audio':
        if (!playback?.submitAudio) throw new Error('timeline audio before preparation')
        playback.submitAudio(event.wire)
        break
      case 'picture': post({ type: 'picture', wire: event.wire }); break
      case 'attached': post({ type: 'attached' }); break
      case 'eos': playback!.end(); break
      case 'peerEnded': peerEnded = true; break
      case 'failed': fail(event.message); break
      default: throw new Error('unexpected timeline event')
    }
  } catch (error) { fail(error) }
}
async function retire(drained = false) {
  if (retiring) {
    if (!drained && graceful && !abort) {
      abort = connection!.close()
      void abort.catch(() => {})
    }
    return
  }
  closing = retiring = true
  graceful = drained
  abort = undefined
  const connectionClosed = drained ? connection!.finish!() : connection?.close()
  const [audio, transport] = await Promise.allSettled([playback?.close(), connectionClosed])
  try {
    await abort
    if (audio.status === 'rejected') throw audio.reason
    if (transport.status === 'rejected' && !(abort && transport.reason === 'timeline finish aborted')) throw transport.reason
  } catch (error) {
    retiring = false
    post({ type: 'closeFailed', message: String(error) })
    return
  }
  post({ type: 'closed', drained: drained && !abort })
  port.close()
}
port.on('message', (message: TimelineCommand) => {
  try {
    if (message.type === 'close') { void retire(); return }
    if (closing || failed) return
    if (message.type === 'accept') connection!.acceptLayout(message.allocation)
    else connection!.sendControl(Buffer.from(message.wire))
  } catch (error) { fail(error) }
})
try {
  const attach = encodeLocalMedia({ kind: 'attach', target: start.target }, 3)
  connection = native.createConnection(start.socketPath, Buffer.from(attach), receive, 3)
} catch (error) { fail(error) }
