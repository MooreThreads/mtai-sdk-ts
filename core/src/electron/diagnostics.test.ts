import { chromiumTextureDiagnostics, textureDiagnostic, type TextureDiagnostic } from './diagnostics'
const identity = { sessionId: 'session', generation: 'generation', attachment: 'attachment', allocation: 9007199254740993n, sequence: 9007199254740995n }
it('keeps frame identifiers lossless in Chromium markers and records the browser clock domain', () => {
  const labels: string[] = [], observer = chromiumTextureDiagnostics(true, label => labels.push(label))
  textureDiagnostic(observer, 'draw.end', identity)
  const event = JSON.parse(labels[0].slice('mtai.texture '.length))
  expect(event.stage).toBe('draw.end')
  expect(event.identity.allocation).toBe('9007199254740993')
  expect(event.identity.sequence).toBe('9007199254740995')
  expect(event.timeOriginMs).toBe(performance.timeOrigin)
  expect(event.performanceMs).toBeGreaterThanOrEqual(0)
})
it('does not sample optional native clocks when diagnostics are disabled and isolates sink/clock failures', () => {
  const clock = jest.fn(() => { throw new Error('clock failed') }), stamp = jest.fn()
  textureDiagnostic(chromiumTextureDiagnostics(false, stamp), 'transfer.begin', identity, {}, clock)
  expect(clock).not.toHaveBeenCalled(); expect(stamp).not.toHaveBeenCalled()
  expect(() => textureDiagnostic(() => { throw new Error('sink failed') }, 'draw.end', identity)).not.toThrow()
  const events: TextureDiagnostic[] = []
  expect(() => textureDiagnostic(event => events.push(event), 'import.begin', identity, {}, clock)).not.toThrow()
  expect(events).toEqual([])
})
