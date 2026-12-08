/** @jest-environment jsdom */
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { Avatar } from './react'
import type { DH2DSession } from './dh2d/types'
import type { AvatarStatus } from './voice/avatarMediaHost'
function render(element: ReturnType<typeof createElement>) {
  const container = document.createElement('div'); document.body.appendChild(container)
  const root = createRoot(container)
  act(() => root.render(element))
  return { unmount() { act(() => root.unmount()); container.remove() }, rerender(next: ReturnType<typeof createElement>) { act(() => root.render(next)) } }
}
afterEach(() => { document.body.innerHTML = '' })
test('Avatar mounts presentation only, replays status and remounts without disposing conversation or audio', () => {
  const handlers = new Set<(status: AvatarStatus) => void>()
  const mountAvatar = jest.fn(), unmountAvatar = jest.fn(), close = jest.fn(), detachMedia = jest.fn(), send = jest.fn()
  const attachMedia = jest.fn(async () => {})
  let mediaStatus: AvatarStatus = 'loading'
  const session = { mountAvatar, unmountAvatar, close, detachMedia, send, attachMedia,
    get mediaStatus() { return mediaStatus },
    on: (_event: string, listener: (status: AvatarStatus) => void) => { handlers.add(listener); listener(mediaStatus); return () => { handlers.delete(listener) } } } as unknown as DH2DSession
  const publish = (value: AvatarStatus) => act(() => {
    mediaStatus = value
    for (const handler of handlers) handler(value)
  })
  const status = jest.fn()
  const first = render(createElement(Avatar, { session, onStatusChange: status }))
  expect(document.querySelector(mountAvatar.mock.calls[0][0])).not.toBeNull();expect(status).toHaveBeenCalledWith('loading')
  publish('failed')
  expect(document.querySelector('[role="alert"]')?.textContent).toBe('Avatar media unavailable')
  const retry = document.querySelector('button')!
  expect(retry.textContent).toBe('Retry avatar')
  act(() => retry.click())
  expect(attachMedia).toHaveBeenCalledTimes(1)
  expect(status).toHaveBeenLastCalledWith('failed')
  publish('loading')
  expect(document.querySelector('button')).toBeNull()
  publish('ready')
  expect(document.querySelector('[role="alert"]')).toBeNull()
  expect(status).toHaveBeenLastCalledWith('ready')
  first.unmount();expect(unmountAvatar).toHaveBeenCalledTimes(1)
  const second = render(createElement(Avatar, { session, onStatusChange: status }));expect(mountAvatar).toHaveBeenCalledTimes(2)
  expect(close).not.toHaveBeenCalled();expect(detachMedia).not.toHaveBeenCalled();expect(send).not.toHaveBeenCalled();second.unmount()
})
test('rerender changes callback without replaying unchanged status or resubscribing', () => {
  let notify!: (status: AvatarStatus) => void
  const on = jest.fn((_event: string, listener: typeof notify) => { notify = listener; listener('ready'); return () => {} })
  const session = { mediaStatus: 'ready', mountAvatar() {}, unmountAvatar() {}, on } as unknown as DH2DSession
  const first = jest.fn(), latest = jest.fn()
  const view = render(createElement(Avatar, { session, onStatusChange: first }))
  view.rerender(createElement(Avatar, { session, onStatusChange: latest }))
  expect(on).toHaveBeenCalledTimes(1); expect(first).toHaveBeenCalledTimes(1); expect(latest).not.toHaveBeenCalled()
  act(() => notify('failed')); expect(latest).toHaveBeenCalledWith('failed'); view.unmount()
})
