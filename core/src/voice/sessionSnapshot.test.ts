import { createSessionSnapshotProjection } from './sessionSnapshot'

test('source-independent capture indicator, revision fencing, and replay are pure', () => {
  const projection = createSessionSnapshotProjection('s')
  const event = { type: 'session.snapshot', session_id: 's', state_epoch: 'e', revision: 1,
    state: { conversation: { state: 'voice', phase: 'capturing' },
      audio_input: { source: 'xunfei', status: 'capturing', source_revision: 2, capture_turn_id: 'A' } } }
  expect(projection.ingest(event)).toEqual([{ type: 'status_change', status: 'listening' }])
  expect(projection.ingest(event)).toEqual([])
  expect(projection.ingest({ ...event, state_epoch: 'old', revision: 99 })).toEqual([])
  expect(projection.replay()).toEqual([{ type: 'status_change', status: 'listening' }])
  const waiting = JSON.parse(JSON.stringify(event))
  waiting.revision = 2
  waiting.state.conversation.phase = 'waiting_playback'
  waiting.state.audio_input.status = 'ready'
  waiting.state.audio_input.capture_turn_id = null
  expect(projection.ingest(waiting)).toEqual([{ type: 'status_change', status: 'talking' }])
})

test('projects trusted tts_error provider_failure and ignores untrusted values', () => {
  const projection = createSessionSnapshotProjection('s')
  const base = {
    type: 'session.snapshot',
    session_id: 's',
    state_epoch: 'e',
    state: {
      conversation: { state: 'ended', phase: 'idle' },
      audio_input: { source: 'xunfei', status: 'ready', source_revision: 1, capture_turn_id: null },
    },
  }
  projection.ingest({ ...base, revision: 1, state: { ...base.state, tts_error: 'raw_error' } })
  expect(projection.snapshot()?.state.tts_error).toBeUndefined()
  projection.ingest({ ...base, revision: 2, state: { ...base.state, tts_error: 'provider_failure' } })
  expect(projection.snapshot()?.state.tts_error).toBe('provider_failure')
  projection.ingest({ ...base, revision: 3 })
  expect(projection.snapshot()?.state.tts_error).toBeUndefined()
})

test('strictly validates network_switching and network_warning without advancing revision on invalid frames', () => {
  const unnegotiated = createSessionSnapshotProjection('s')
  const base = {
    type: 'session.snapshot',
    session_id: 's',
    state_epoch: 'e',
    state: {
      conversation: { state: 'ended', phase: 'idle' },
      audio_input: { source: 'xunfei', status: 'ready', source_revision: 1, capture_turn_id: null },
    },
  }
  // Unnegotiated projection must reject network_warning and not advance revision.
  expect(unnegotiated.ingest({ ...base, revision: 1, state: { ...base.state, network_warning: 'wifi_unstable' } })).toEqual([])
  expect(unnegotiated.snapshot()).toBeUndefined()

  const projection = createSessionSnapshotProjection('s')
  projection.acknowledge('e')
  expect(projection.ingest({
    ...base, revision: 1,
    state: { ...base.state, service: { status: 'ready' }, network_warning: 'wifi_unstable' },
  })).toHaveLength(1)
  expect(projection.snapshot()?.state.network_warning).toBe('wifi_unstable')

  // Invalid network_warning value (including null) is rejected without advancing revision.
  expect(projection.ingest({
    ...base, revision: 2,
    state: { ...base.state, service: { status: 'ready' }, network_warning: null },
  })).toEqual([])
  expect(projection.snapshot()?.revision).toBe(1)

  // Revision 2 is still accepted after the rejected frame.
  expect(projection.ingest({
    ...base, revision: 2,
    state: { ...base.state, service: { status: 'unavailable', reason: 'network_switching' } },
  })).toHaveLength(1)
  expect(projection.service()).toEqual({ status: 'unavailable', reason: 'network_switching' })
  expect(projection.snapshot()?.state.network_warning).toBeUndefined()
})
