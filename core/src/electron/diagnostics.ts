import type { TextureIdentity } from './mainTexture'

export type TextureDiagnosticStage = 'eligible' | 'submission.receipt' | 'import.begin' | 'import.end'
  | 'picture.received' | 'picture.eligible' | 'picture.applied' | 'picture.unseen'
  | 'transfer.begin' | 'transfer.end' | 'receiver.entry' | 'receiver.validated'
  | 'copy.begin' | 'copy.end' | 'draw.begin' | 'draw.end' | 'submission.healthy'
  | 'references.released' | 'main.release.complete' | 'reuse.send.begin' | 'reuse.send.end'
export type TextureDiagnostic = Readonly<{
  stage: TextureDiagnosticStage
  identity: TextureIdentity
  performanceMs: number
  timeOriginMs: number
  detail: Readonly<Record<string, string | number | boolean>>
}>
/** Best-effort synchronous, nonblocking observer. Never retain media resources
 * or perform filesystem work here. There is no implicit main-process sink. */
export type TextureDiagnosticObserver = (event: TextureDiagnostic) => void

export function textureDiagnostic(observer: TextureDiagnosticObserver | undefined,
  stage: TextureDiagnosticStage, identity: TextureIdentity,
  detail: TextureDiagnostic['detail'] = {}, monotonicNs?: () => bigint): void {
  if (!observer) return
  try {
    observer(Object.freeze({ stage, identity: Object.freeze({ ...identity }),
      performanceMs: performance.now(), timeOriginMs: performance.timeOrigin,
      detail: Object.freeze({ ...detail, ...(monotonicNs ? { monotonicNs: monotonicNs().toString() } : {}) }) }))
  } catch { /* Diagnostic failure must not acquire playback/retirement authority. */ }
}

/** Chromium renderer TimeStamp events, collected only by an external trace.
 * No User Timing entries, diagnostic IPC, log writer or presentation claim. */
export function chromiumTextureDiagnostics(enabled: boolean,
  stamp: (label: string) => void = label => console.timeStamp(label)): TextureDiagnosticObserver | undefined {
  if (!enabled) return undefined
  return event => stamp('mtai.texture ' + JSON.stringify(event,
    (_key, value) => typeof value === 'bigint' ? value.toString() : value))
}
