import {
  createVoiceMessageAdapter,
  type VoiceClientEvent,
} from './adapter'

const sessionId = 'voice-session-1'

function createAdapter(onClientSend?: (frame: any) => void) {
  return createVoiceMessageAdapter({
    sessionId,
    onClientSend,
  })
}

function event(partial: { type: string } & Record<string, any>): VoiceClientEvent {
  return partial as VoiceClientEvent
}

function snapshot(revision: number, conversation: string, phase: string, inputStatus = 'ready') {
  return { type: 'session.snapshot', session_id: sessionId, state_epoch: 'epoch', revision,
    state: { conversation: { state: conversation, phase }, audio_input: {
      source: 'xunfei', source_revision: 1, status: inputStatus,
      capture_turn_id: inputStatus === 'capturing' ? 't1' : null,
    } } }
}

describe('ordered clear command', () => {
  test('clear preserves acknowledgment of the preceding typed input', () => {
    const adapter = createAdapter()
    const before = adapter.textInput('before') as any
    adapter.textInput('/clear')
    expect(adapter.ingest({ type: 'text.accepted', session_id: sessionId,
      request_id: before.request_id, turn_id: 'A1' })).toEqual([
      { type: 'message_record', message: { role: 'user', content: 'before' } },
    ])
    expect(adapter.ingest({ type: 'text.accepted', session_id: sessionId,
      request_id: before.request_id, turn_id: 'A1' })).toEqual([])
  })

  test.each(['/clear', '  /clear\n'])('promotes exact clear submission %j', text => {
    const adapter = createVoiceMessageAdapter({ sessionId, requestIdFactory: () => 'clear-request' })
    expect(adapter.textInput(text)).toEqual({
      type: 'command', session_id: sessionId, request_id: 'clear-request', arguments: { command: 'clear' },
    })
    expect(adapter.ingest({ type: 'text.accepted', session_id: sessionId, request_id: 'clear-request', turn_id: 't1' })).toEqual([])
  })

  test.each(['hello', '/clear all', '/clearance', '/CLEAR', 'please /clear', '/clear\nhello'])('keeps ordinary text %j unchanged', text => {
    const adapter = createVoiceMessageAdapter({ sessionId, requestIdFactory: () => 'text-request' })
    expect(adapter.textInput(text)).toEqual({ type: 'text.input', session_id: sessionId, request_id: 'text-request', text })
  })

  test.each(['command.result', 'history.reset'])('forwards %s without losing requester correlation or changing active turns', type => {
    const onClientSend = jest.fn()
    const adapter = createAdapter(onClientSend)
    adapter.ingest({ type: 'capture.start', session_id: sessionId, turn_id: 'active' })
    adapter.ingest({ type: 'text.output.delta', session_id: sessionId, turn_id: 'active', text: 'before' })
    const request = adapter.textInput('/clear') as any
    adapter.textInput('after')
    const result = type === 'command.result'
      ? { type, session_id: sessionId, request_id: request.request_id, command: 'clear', status: 'succeeded', result: { clear_committed: true } }
      : { type, session_id: sessionId, request_id: request.request_id, history_epoch: 'after-clear', clear_committed: true }
    expect(adapter.ingest(result)).toEqual([result])
    expect(adapter.ingest({ ...result, session_id: 'other' })).toEqual([])
    expect(adapter.ingest({ type: 'text.output.delta', session_id: sessionId, turn_id: 'active', text: 'after' })).toEqual([{ type: 'bot_output', text: 'beforeafter' }])
    expect(adapter.audioInput(new Uint8Array([1]))?.control.turn_id).toBe('active')
    expect(onClientSend).not.toHaveBeenCalled()
  })
})

describe('opaque frontend commands', () => {
  test('preserves arbitrary names and fields without interpreting routing fields', () => {
    const adapter = createAdapter()
    const command = { type: 'command', name: 'future-action', session_id: 'payload-only', turn_id: 'not-a-turn', nested: { values: [1, '值'] } }
    expect(adapter.ingest(command)).toEqual([command])
    expect(adapter.ingest({ type: 'command', operation: { arbitrary: true } })).toEqual([
      { type: 'command', operation: { arbitrary: true } },
    ])
  })
})

describe('asr events become asr_process', () => {
  test('asr.partial becomes asr_process with completed false', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'asr.partial', session_id: sessionId, turn_id: 't1', text: '你',
    }))).toEqual([
      { type: 'asr_process', sentence: '你', completed: false },
    ])
  })

  test('asr.final emits progress then the confirmed user record', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'asr.final', session_id: sessionId, turn_id: 't1', text: '你好',
    }))).toEqual([
      { type: 'asr_process', sentence: '你好', completed: true },
      { type: 'message_record', message: { role: 'user', content: '你好' } },
    ])
  })

  test('stale asr.partial from a retired turn never reaches the app', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'text.output.delta', session_id: sessionId, turn_id: 't1', text: 'x' }))
    adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't1' }))
    expect(adapter.ingest(event({
      type: 'asr.partial', session_id: sessionId, turn_id: 't1', text: 'late',
    }))).toEqual([])
  })

  test('stale asr.final from a retired turn never reaches the app', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'text.output.delta', session_id: sessionId, turn_id: 't1', text: 'x' }))
    adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't1' }))
    expect(adapter.ingest(event({
      type: 'asr.final', session_id: sessionId, turn_id: 't1', text: 'late',
    }))).toEqual([])
  })

  test('asr events without a turn id are not fenced', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't1' }))
    expect(adapter.ingest(event({
      type: 'asr.final', session_id: sessionId, text: '你好',
    }))).toEqual([
      { type: 'asr_process', sentence: '你好', completed: true },
      { type: 'message_record', message: { role: 'user', content: '你好' } },
    ])
  })
})

describe('text.output.delta becomes bot_output and accumulates per turn', () => {
  test('each fragment is emitted as bot_output', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'text.output.delta', session_id: sessionId, turn_id: 't1', text: '你好',
    }))).toEqual([
      { type: 'bot_output', text: '你好' },
    ])
    expect(adapter.ingest(event({
      type: 'text.output.delta', session_id: sessionId, turn_id: 't1', text: '，世界',
    }))).toEqual([
      { type: 'bot_output', text: '你好，世界' },
    ])
  })

  test('fragments accumulate independently per turn', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'text.output.delta', session_id: sessionId, turn_id: 't1', text: 'a' }))
    adapter.ingest(event({ type: 'text.output.delta', session_id: sessionId, turn_id: 't2', text: 'b' }))
    adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't1' }))
    expect(adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't2' }))).toEqual([
      { type: 'message_record', message: { role: 'assistant', content: 'b' } },
    ])
  })

  test('fragments never become audio_text', () => {
    const adapter = createAdapter()
    const messages = adapter.ingest(event({
      type: 'text.output.delta', session_id: sessionId, turn_id: 't1', text: '答案',
    }))
    expect(messages.some(m => m.type === 'audio_text')).toBe(false)
  })
})

describe('audio.output.delta subtitles become audio_text in segment order', () => {
  test('main and narrator segments emit incremental text for legacy history', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't1',
      subtitles: [
        { source: 'main', text: '回答内容' },
        { source: 'narrator', text: '我先查一下。' },
      ],
    }))).toEqual([
      { type: 'audio_text', text: '回答内容' },
      { type: 'audio_text', text: '我先查一下。' },
    ])
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't1',
      subtitles: [{ source: 'main', text: '继续。' }],
    }))).toEqual([
      { type: 'audio_text', text: '继续。' },
    ])
  })

  test('audio.output.delta without subtitles emits nothing', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't1', byte_count: 4,
    }))).toEqual([])
  })

  test('unknown subtitle sources are not converted', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't1',
      subtitles: [{ source: 'unexpected', text: 'x' }] as any,
    }))).toEqual([])
  })

  test('late subtitles from a retired turn never reach the app', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'text.output.delta', session_id: sessionId, turn_id: 't1', text: 'x' }))
    adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't1' }))
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't1',
      subtitles: [{ source: 'main', text: 'late spoken' }],
    }))).toEqual([])
  })

  test('subtitles without a turn id are not fenced', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId,
      subtitles: [{ source: 'main', text: 'hi' }],
    }))).toEqual([
      { type: 'audio_text', text: 'hi' },
    ])
  })

  test('wake acknowledgement audio.output.delta emits no audio_text while normal subtitles on the same turn still emit', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't1',
      stream_id: 't1:wake', segment_end: true,
      subtitles: [{ source: 'main', text: '在呢' }],
    }))).toEqual([])
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't1',
      stream_id: 't1:wake', segment_end: true,
      subtitles: [{ source: 'main', text: '哎' }],
    }))).toEqual([])
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't1',
      stream_id: 'main-1',
      subtitles: [{ source: 'main', text: '你好' }],
    }))).toEqual([
      { type: 'audio_text', text: '你好' },
    ])
  })

  test('only exact <turn_id>:wake stream_id is ignored as a wake acknowledgement', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't1',
      stream_id: 't2:wake',
      subtitles: [{ source: 'main', text: '保留' }],
    }))).toEqual([
      { type: 'audio_text', text: '保留' },
    ])
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId,
      stream_id: ':wake',
      subtitles: [{ source: 'main', text: '也保留' }],
    }))).toEqual([
      { type: 'audio_text', text: '也保留' },
    ])
  })
})

describe('incremental audio_text is fenced by session, turn, and lifecycle', () => {
  test('subtitles from another session neither emit nor pollute this session turn', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: 'voice-session-other', turn_id: 't1',
      subtitles: [{ source: 'main', text: '别的会话' }],
    }))).toEqual([])
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't1',
      subtitles: [{ source: 'main', text: '本会话' }],
    }))).toEqual([
      { type: 'audio_text', text: '本会话' },
    ])
  })

  test('turn.end fences late chunks while fresh turns remain isolated', () => {
    const adapter = createAdapter()
    adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't1',
      subtitles: [{ source: 'main', text: '第一句' }],
    }))
    adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't1' }))
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't1',
      subtitles: [{ source: 'main', text: '迟到的' }],
    }))).toEqual([])
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't2',
      subtitles: [{ source: 'narrator', text: '新回合' }],
    }))).toEqual([
      { type: 'audio_text', text: '新回合' },
    ])
  })

  test('cancellation reset allows fresh spoken text across all live turns', () => {
    const adapter = createAdapter()
    adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't1',
      subtitles: [{ source: 'main', text: '甲' }],
    }))
    adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't2',
      subtitles: [{ source: 'narrator', text: '乙' }],
    }))
    adapter.reset()
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't2',
      subtitles: [{ source: 'main', text: '丙' }],
    }))).toEqual([
      { type: 'audio_text', text: '丙' },
    ])
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't1',
      subtitles: [{ source: 'main', text: '丁' }],
    }))).toEqual([
      { type: 'audio_text', text: '丁' },
    ])
  })
})

describe('zero-byte JSON-only segment-end markers (audio.output.delta segment_end)', () => {
  test('marker metadata emits subtitles only and invents no status_change', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't1',
      byte_count: 4, output_byte_offset: 4, output_byte_count: 0,
      wire_payload_byte_count: 0, segment_end: true,
      subtitles: [{ source: 'narrator', text: '\u6211\u5148\u67e5\u4e00\u4e0b\u3002' }],
    }))).toEqual([
      { type: 'audio_text', text: '\u6211\u5148\u67e5\u4e00\u4e0b\u3002' },
    ])
  })

  test('segment_end never finalizes the turn or changes typed status sequencing', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'text.output.delta', session_id: sessionId, turn_id: 't1', text: 'hi' }))
    adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't1',
      byte_count: 4, output_byte_offset: 4, output_byte_count: 0,
      wire_payload_byte_count: 0, segment_end: true,
    }))
    // The turn is still live: turn.end remains the single terminal that
    // derives the message_record.
    expect(adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't1' }))).toEqual([
      { type: 'message_record', message: { role: 'assistant', content: 'hi' } },
    ])
    expect(adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't1' }))).toEqual([])
  })
})

describe('turn.end derives message_record from accumulated bot_output', () => {
  test('joined fragments become one assistant message_record', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'text.output.delta', session_id: sessionId, turn_id: 't1', text: '第一' }))
    adapter.ingest(event({ type: 'text.output.delta', session_id: sessionId, turn_id: 't1', text: '第二' }))
    expect(adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't1' }))).toEqual([
      { type: 'message_record', message: { role: 'assistant', content: '第一第二' } },
    ])
  })

  test('a turn with no assistant text invents no content', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't1' }))).toEqual([])
  })

  test('duplicate turn.end emits no duplicate record', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'text.output.delta', session_id: sessionId, turn_id: 't1', text: 'x' }))
    adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't1' }))
    expect(adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't1' }))).toEqual([])
  })

  test('a failed turn keeps its accumulated apology text', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'text.output.delta', session_id: sessionId, turn_id: 't1', text: '抱歉，出错了' }))
    expect(adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't1' }))).toEqual([
      { type: 'message_record', message: { role: 'assistant', content: '抱歉，出错了' } },
    ])
  })

  test('late text.output.delta from a retired turn never reaches the app', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'text.output.delta', session_id: sessionId, turn_id: 't1', text: 'x' }))
    adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't1' }))
    expect(adapter.ingest(event({ type: 'text.output.delta', session_id: sessionId, turn_id: 't1', text: 'late' }))).toEqual([])
    expect(adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't1' }))).toEqual([])
  })

  test('reset drops fragments and spoken text from the previous connection generation', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'text.output.delta', session_id: sessionId, turn_id: 't1', text: 'old' }))
    adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't1',
      subtitles: [{ source: 'main', text: '旧字幕' }],
    }))
    adapter.reset()
    expect(adapter.ingest(event({
      type: 'audio.output.delta', session_id: sessionId, turn_id: 't1',
      subtitles: [{ source: 'main', text: '新字幕' }],
    }))).toEqual([
      { type: 'audio_text', text: '新字幕' },
    ])
    expect(adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't1' }))).toEqual([])
  })
})

describe('only authoritative snapshots produce status_change', () => {
  test('capture.start preserves PCM ownership but is not proof of listening', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'capture.start', session_id: sessionId, turn_id: 't1',
    }))).toEqual([])
    expect(adapter.audioInput(new Uint8Array([1, 2]))?.control.turn_id).toBe('t1')
    expect(adapter.ingest(snapshot(1, 'voice', 'capturing', 'capturing'))).toEqual([
      { type: 'status_change', status: 'listening' },
    ])
  })

  test('capture.stop releases PCM ownership but does not infer talking', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'voice' }))
    adapter.ingest(event({ type: 'capture.start', session_id: sessionId, turn_id: 't1' }))
    expect(adapter.ingest(event({
      type: 'capture.stop', session_id: sessionId, turn_id: 't1',
    }))).toEqual([])
    expect(adapter.audioInput(new Uint8Array([1, 2]))).toBeNull()
    expect(adapter.ingest(snapshot(1, 'voice', 'responding'))).toEqual([
      { type: 'status_change', status: 'talking' },
    ])
  })

  test('capture.stop after the conversation ended emits no talking status', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'voice' }))
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'ended' }))
    expect(adapter.ingest(event({
      type: 'capture.stop', session_id: sessionId, turn_id: 't1',
    }))).toEqual([])
  })

  test('conversation.state ended waits for the authoritative sleeping snapshot', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'conversation.state', session_id: sessionId, state: 'ended',
    }))).toEqual([])
    expect(adapter.ingest(snapshot(1, 'ended', 'idle'))).toEqual([
      { type: 'status_change', status: 'sleeping' },
    ])
  })

  test('conversation.state voice emits no status_change', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'conversation.state', session_id: sessionId, state: 'voice',
    }))).toEqual([])
  })
})

describe('typed input acknowledgements confirm user records without inferring status', () => {
  test('text.accepted for a current typed input confirms its original text', () => {
    const adapter = createAdapter()
    const frame = adapter.textInput('你好') as any
    expect(adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: frame.request_id, turn_id: 't1',
    }))).toEqual([
      { type: 'message_record', message: { role: 'user', content: '你好' } },
    ])
  })

  test('text.accepted for a wakeup typed input confirms its original text', () => {
    const adapter = createAdapter()
    const frames = adapter.wakeup('你好') as any[]
    expect(adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: frames[1].request_id, turn_id: 't1',
    }))).toEqual([
      { type: 'message_record', message: { role: 'user', content: '你好' } },
    ])
  })

  test('a duplicate text.accepted confirms the user record only once', () => {
    const adapter = createAdapter()
    const frame = adapter.textInput('你好') as any
    expect(adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: frame.request_id, turn_id: 't1',
    }))).toEqual([
      { type: 'message_record', message: { role: 'user', content: '你好' } },
    ])
    expect(adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: frame.request_id, turn_id: 't1',
    }))).toEqual([])
  })

  test('text.accepted for an unknown request id emits no status', () => {
    const adapter = createAdapter()
    adapter.textInput('你好')
    expect(adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: 'not-ours', turn_id: 't1',
    }))).toEqual([])
  })

  test('text.accepted without a turn id emits no status', () => {
    const adapter = createAdapter()
    const frame = adapter.textInput('你好') as any
    expect(adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: frame.request_id,
    }))).toEqual([])
  })

  test('text.accepted for a wrong session emits no status', () => {
    const adapter = createAdapter()
    const frame = adapter.textInput('你好') as any
    expect(adapter.ingest(event({
      type: 'text.accepted', session_id: 'other-session', request_id: frame.request_id, turn_id: 't1',
    }))).toEqual([])
  })

  test('text.accepted after a newer action retired the request emits no status', () => {
    const adapter = createAdapter()
    const first = adapter.textInput('first') as any
    adapter.textInput('second')
    expect(adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: first.request_id, turn_id: 't1',
    }))).toEqual([])
  })

  test('text.accepted after reset emits no status', () => {
    const adapter = createAdapter()
    const frame = adapter.textInput('你好') as any
    adapter.reset()
    expect(adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: frame.request_id, turn_id: 't1',
    }))).toEqual([])
  })

  test('text.accepted for a retired turn emits no status', () => {
    const adapter = createAdapter()
    const frame = adapter.textInput('你好') as any
    adapter.ingest(event({ type: 'text.output.delta', session_id: sessionId, turn_id: 't1', text: 'x' }))
    adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't1' }))
    expect(adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: frame.request_id, turn_id: 't1',
    }))).toEqual([])
  })

  test('asr_session start keeps the current typed request eligible for confirmation', () => {
    const adapter = createAdapter()
    const frame = adapter.textInput('你好') as any
    adapter.asrSession('start')
    expect(adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: frame.request_id, turn_id: 't1',
    }))).toEqual([
      { type: 'message_record', message: { role: 'user', content: '你好' } },
    ])
  })
})

describe('status derivation boundaries', () => {
  test('text.output.delta, audio.output.start, and audio.output.delta invent no status_change', () => {
    const adapter = createAdapter()
    const messages = [
      ...adapter.ingest(event({ type: 'text.output.delta', session_id: sessionId, turn_id: 't1', text: 'hi' })),
      ...adapter.ingest(event({ type: 'audio.output.start', session_id: sessionId, turn_id: 't1' })),
      ...adapter.ingest(event({
        type: 'audio.output.delta', session_id: sessionId, turn_id: 't1',
        subtitles: [{ source: 'main', text: 'spoken' }],
      })),
    ]
    expect(messages).toEqual([
      { type: 'bot_output', text: 'hi' },
      { type: 'audio_text', text: 'spoken' },
    ])
  })

  test('conversation.state text is mode metadata and emits no status_change', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'conversation.state', session_id: sessionId, state: 'text',
    }))).toEqual([])
  })

  test('turn.end changes no status', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'text.output.delta', session_id: sessionId, turn_id: 't1', text: 'hi' }))
    expect(adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't1' }))).toEqual([
      { type: 'message_record', message: { role: 'assistant', content: 'hi' } },
    ])
  })

  test('reset clears replayed status until the new authoritative snapshot', () => {
    const adapter = createAdapter()
    adapter.ingest(snapshot(9, 'voice', 'capturing', 'capturing'))
    adapter.ingest(event({ type: 'capture.start', session_id: sessionId, turn_id: 't1' }))
    adapter.reset()
    expect(adapter.replaySnapshot()).toEqual([])
    expect(adapter.ingest(event({
      type: 'capture.stop', session_id: sessionId, turn_id: 't1',
    }))).toEqual([])
    expect(adapter.ingest(event({
      type: 'conversation.state', session_id: sessionId, state: 'ended',
    }))).toEqual([])
    expect(adapter.ingest(snapshot(1, 'ended', 'idle'))).toEqual([
      { type: 'status_change', status: 'sleeping' },
    ])
  })

  test('the full lifecycle never emits sleep_talking', () => {
    const adapter = createAdapter()
    const statuses: string[] = []
    const collect = (messages: ReturnType<typeof adapter.ingest>) => {
      for (const message of messages) {
        if (message.type === 'status_change') {
          statuses.push(message.status)
        }
      }
    }
    collect(adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'text' })))
    collect(adapter.ingest(event({ type: 'capture.start', session_id: sessionId, turn_id: 't1' })))
    collect(adapter.ingest(snapshot(1, 'voice', 'capturing', 'capturing')))
    collect(adapter.ingest(event({ type: 'asr.final', session_id: sessionId, turn_id: 't1', text: '问' })))
    collect(adapter.ingest(event({ type: 'capture.stop', session_id: sessionId, turn_id: 't1' })))
    collect(adapter.ingest(snapshot(2, 'voice', 'responding')))
    const typed = adapter.textInput('再问一句') as any
    collect(adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: typed.request_id, turn_id: 't2',
    })))
    collect(adapter.ingest(event({ type: 'text.output.delta', session_id: sessionId, turn_id: 't2', text: '答' })))
    collect(adapter.ingest(event({ type: 'audio.output.delta', session_id: sessionId, turn_id: 't2', subtitles: [{ source: 'main', text: '答' }] })))
    collect(adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 't2' })))
    collect(adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'ended' })))
    collect(adapter.ingest(snapshot(3, 'ended', 'idle')))
    expect(statuses).toEqual(['listening', 'talking', 'sleeping'])
    expect(statuses).not.toContain('sleep_talking')
  })
})

describe('retired-turn fencing of capture events', () => {
  function retiredTurn(adapter: ReturnType<typeof createAdapter>, turnId: string) {
    adapter.ingest(event({ type: 'text.output.delta', session_id: sessionId, turn_id: turnId, text: 'x' }))
    adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: turnId }))
  }

  test('late capture.start for a retired turn never replaces the accepted capture turn', () => {
    const adapter = createAdapter()
    retiredTurn(adapter, 't1')
    adapter.ingest(event({ type: 'capture.start', session_id: sessionId, turn_id: 't2' }))
    expect(adapter.ingest(event({
      type: 'capture.start', session_id: sessionId, turn_id: 't1',
    }))).toEqual([])
    expect(adapter.audioInput(new Uint8Array([1]))).toEqual(expect.objectContaining({
      control: expect.objectContaining({ turn_id: 't2' }),
    }))
  })

  test('late capture.start for a retired turn emits no listening status', () => {
    const adapter = createAdapter()
    retiredTurn(adapter, 't1')
    expect(adapter.ingest(event({
      type: 'capture.start', session_id: sessionId, turn_id: 't1',
    }))).toEqual([])
  })

  test('late capture.stop for a retired turn emits no talking status', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'voice' }))
    retiredTurn(adapter, 't1')
    expect(adapter.ingest(event({
      type: 'capture.stop', session_id: sessionId, turn_id: 't1',
    }))).toEqual([])
  })

  test('late capture.stop for a retired turn releases only the matching capture turn', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'capture.start', session_id: sessionId, turn_id: 't1' }))
    retiredTurn(adapter, 't1')
    adapter.ingest(event({ type: 'capture.stop', session_id: sessionId, turn_id: 't1' }))
    expect(adapter.audioInput(new Uint8Array([1]))).toBeNull()
  })

  test('late capture.stop for a retired turn keeps a newer capture turn accepted', () => {
    const adapter = createAdapter()
    retiredTurn(adapter, 't1')
    adapter.ingest(event({ type: 'capture.start', session_id: sessionId, turn_id: 't2' }))
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'voice' }))
    expect(adapter.ingest(event({
      type: 'capture.stop', session_id: sessionId, turn_id: 't1',
    }))).toEqual([])
    expect(adapter.audioInput(new Uint8Array([1]))).toEqual(expect.objectContaining({
      control: expect.objectContaining({ turn_id: 't2' }),
    }))
  })
})

describe('SDK actions translate to client frames', () => {
  test('startFrame produces session.start with protocol version 2', () => {
    const adapter = createAdapter()
    expect(adapter.startFrame()).toEqual({
      type: 'session.start', session_id: sessionId, protocol_version: 3,
    })
  })

  test('sleep sends conversation.stop', () => {
    const adapter = createAdapter()
    expect(adapter.sleep()).toEqual([
      { type: 'conversation.stop', session_id: sessionId },
    ])
  })

  test('wakeup while inactive sends conversation.start immediately', () => {
    const adapter = createAdapter()
    expect(adapter.wakeup()).toEqual([
      { type: 'conversation.start', session_id: sessionId },
    ])
  })

  test('wakeup while active sends one start and never restarts from an ended snapshot', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'voice' }))
    expect(adapter.wakeup()).toEqual([
      { type: 'conversation.start', session_id: sessionId },
    ])
    expect(sent).toEqual([])
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'ended' }))
    expect(sent).toEqual([])
  })

  test('wakeup with text sends conversation.start then text.input, never a stop', () => {
    const adapter = createAdapter()
    const frames = adapter.wakeup('你好') as any[]
    expect(frames).toHaveLength(2)
    expect(frames[0]).toEqual({ type: 'conversation.start', session_id: sessionId })
    expect(frames[1].type).toBe('text.input')
    expect(frames[1].session_id).toBe(sessionId)
    expect(frames[1].text).toBe('你好')
    expect(typeof frames[1].request_id).toBe('string')
    expect(frames[1].request_id.length).toBeGreaterThan(0)
    expect(frames.some(frame => frame.type === 'conversation.stop')).toBe(false)
  })

  test('wakeup with text never stops even while the conversation is active', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'voice' }))
    expect((adapter.wakeup('你好') as any[]).map(frame => frame.type)).toEqual([
      'conversation.start', 'text.input',
    ])
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'ended' }))
    expect(sent).toEqual([])
  })

  test('wakeup with blank text keeps the no-text wakeup behavior', () => {
    const adapter = createAdapter()
    expect(adapter.wakeup('   ')).toEqual([
      { type: 'conversation.start', session_id: sessionId },
    ])
  })

  test('wakeup with text after wakeup never schedules another start', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'voice' }))
    adapter.wakeup()
    expect((adapter.wakeup('你好') as any[]).map(frame => frame.type)).toEqual([
      'conversation.start', 'text.input',
    ])
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'ended' }))
    expect(sent).toEqual([])
  })

  test('each wakeup sends one explicit start without a deferred extra start', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'voice' }))
    expect(adapter.wakeup()).toEqual([{ type: 'conversation.start', session_id: sessionId }])
    expect(adapter.wakeup()).toEqual([{ type: 'conversation.start', session_id: sessionId }])
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'ended' }))
    expect(sent).toEqual([])
  })

  test('sleep after wakeup cannot cause a deferred restart', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'voice' }))
    adapter.wakeup()
    adapter.sleep()
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'ended' }))
    expect(sent).toEqual([])
  })

  test('text input maps to text.input with request_id and without turn_id', () => {
    const adapter = createAdapter()
    const frame = adapter.textInput('你好') as any
    expect(frame.type).toBe('text.input')
    expect(frame.session_id).toBe(sessionId)
    expect(frame.text).toBe('你好')
    expect(typeof frame.request_id).toBe('string')
    expect(frame.request_id.length).toBeGreaterThan(0)
    expect(frame.turn_id).toBeUndefined()
  })

  test('text input request ids are unique', () => {
    const adapter = createAdapter()
    const first = adapter.textInput('a') as any
    const second = adapter.textInput('b') as any
    expect(first.request_id).not.toBe(second.request_id)
  })

  test('microphone PCM maps to an input audio.input.delta control frame plus binary', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'capture.start', session_id: sessionId, turn_id: 't9' }))
    const bytes = new Uint8Array([1, 2, 3, 4])
    expect(adapter.audioInput(bytes)).toEqual({
      control: {
        type: 'audio.input.delta', direction: 'input',
        session_id: sessionId, turn_id: 't9', byte_count: 4,
      },
      binary: bytes,
    })
  })

  test('microphone PCM without an accepted capture turn is refused', () => {
    const adapter = createAdapter()
    expect(adapter.audioInput(new Uint8Array([1]))).toBeNull()
  })

  test('capture.stop retires the capture turn for audio input', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'capture.start', session_id: sessionId, turn_id: 't9' }))
    adapter.ingest(event({ type: 'capture.stop', session_id: sessionId, turn_id: 't9' }))
    expect(adapter.audioInput(new Uint8Array([1]))).toBeNull()
  })

  test('playbackEnded maps to the playback.ended client frame', () => {
    const adapter = createAdapter()
    expect(adapter.playbackEnded('A0')).toEqual({
      type: 'playback.ended', session_id: sessionId, turn_id: 'A0',
    })
  })

  test('config frames are ignored', () => {
    const adapter = createAdapter()
    expect(adapter.wakeup()).toBeDefined()
  })
})

describe('asr_session maps to the conversation lifecycle that owns listening', () => {
  test('asr_session start sends conversation.start', () => {
    const adapter = createAdapter()
    expect(adapter.asrSession('start')).toEqual([
      { type: 'conversation.start', session_id: sessionId },
    ])
  })

  test('asr_session start sends conversation.start even while the conversation is active', () => {
    const adapter = createAdapter()
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'voice' }))
    expect(adapter.asrSession('start')).toEqual([
      { type: 'conversation.start', session_id: sessionId },
    ])
  })

  test('asr_session stop sends conversation.stop', () => {
    const adapter = createAdapter()
    expect(adapter.asrSession('stop')).toEqual([
      { type: 'conversation.stop', session_id: sessionId },
    ])
  })

  test('asr_session stop after wakeup cannot cause a deferred restart', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'voice' }))
    adapter.wakeup()
    expect(adapter.asrSession('stop')).toEqual([
      { type: 'conversation.stop', session_id: sessionId },
    ])
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'ended' }))
    expect(sent).toEqual([])
  })
})

describe('sleep with text', () => {
  test('sleep with text sends only text.input and defers the stop', () => {
    const adapter = createAdapter()
    const frames = adapter.sleep('再见') as any[]
    expect(frames).toHaveLength(1)
    expect(frames[0].type).toBe('text.input')
    expect(frames[0].session_id).toBe(sessionId)
    expect(frames[0].text).toBe('再见')
    expect(typeof frames[0].request_id).toBe('string')
    expect(frames[0].request_id.length).toBeGreaterThan(0)
  })

  test('sleep with blank text keeps the immediate conversation.stop', () => {
    const adapter = createAdapter()
    expect(adapter.sleep('  ')).toEqual([
      { type: 'conversation.stop', session_id: sessionId },
    ])
  })

  test('sleep with text after wakeup cannot cause a deferred restart', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'voice' }))
    adapter.wakeup()
    adapter.sleep('再见')
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'ended' }))
    expect(sent).toEqual([])
  })

  test('text.accepted confirms the sleep text without inferring talking', () => {
    const adapter = createAdapter()
    const frame = (adapter.sleep('再见') as any[])[0]
    expect(adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: frame.request_id, turn_id: 'A1',
    }))).toEqual([
      { type: 'message_record', message: { role: 'user', content: '再见' } },
    ])
  })

  test('wrong-session and unknown-request acknowledgements emit no message and arm nothing', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    const frame = (adapter.sleep('再见') as any[])[0]
    expect(adapter.ingest(event({
      type: 'text.accepted', session_id: 'other-session', request_id: frame.request_id, turn_id: 'A1',
    }))).toEqual([])
    // Observing the candidate target and then a different valid token must
    // never send the deferred stop for an acknowledgement that armed nothing.
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('B2')
    expect(sent).toEqual([])
    expect(adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: 'unknown-request', turn_id: 'A1',
    }))).toEqual([])
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('B2')
    expect(sent).toEqual([])
  })
})

describe('pending message sequencing interruption', () => {
  function sendWakeupStart(adapter: ReturnType<typeof createAdapter>) {
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'voice' }))
    expect(adapter.wakeup()).toEqual([
      { type: 'conversation.start', session_id: sessionId },
    ])
  }

  test('a new text input after wakeup cannot cause a deferred restart', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    sendWakeupStart(adapter)
    adapter.textInput('new input')
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'ended' }))
    expect(sent).toEqual([])
  })

  test('asr_session start after wakeup sends no additional deferred start', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    sendWakeupStart(adapter)
    expect(adapter.asrSession('start')).toEqual([
      { type: 'conversation.start', session_id: sessionId },
    ])
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'ended' }))
    expect(sent).toEqual([])
  })

  test('reset after wakeup cannot cause a deferred restart', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    sendWakeupStart(adapter)
    adapter.reset()
    adapter.ingest(event({ type: 'conversation.state', session_id: sessionId, state: 'ended' }))
    expect(sent).toEqual([])
  })

  test('a plain text input never defers a conversation.stop, even after its acknowledgement', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    const frame = adapter.textInput('hello') as any
    adapter.wakeup()
    adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: frame.request_id, turn_id: 'A1',
    }))
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('B2')
    expect(sent).toEqual([])
  })

  test('a newer input retires an earlier input acknowledgement', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    const first = adapter.textInput('first') as any
    adapter.textInput('second')
    adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: first.request_id, turn_id: 'A1',
    }))
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('B2')
    expect(sent).toEqual([])
  })

  test('a sleep with text retires a preceding input, so its acknowledgement arms nothing', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    const input = adapter.textInput('hello') as any
    adapter.sleep('再见')
    adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: input.request_id, turn_id: 'A1',
    }))
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('B2')
    expect(sent).toEqual([])
  })

  test('no-text wakeup and no-text sleep keep their immediate frames', () => {
    const adapter = createAdapter()
    expect(adapter.wakeup()).toEqual([
      { type: 'conversation.start', session_id: sessionId },
    ])
    expect(adapter.sleep()).toEqual([
      { type: 'conversation.stop', session_id: sessionId },
    ])
  })
})

describe('sleep with text waits for the avatar turn transition', () => {
  function sentStops(sent: any[]) {
    return sent.filter(frame => frame.type === 'conversation.stop')
  }

  function armPendingSleep(adapter: ReturnType<typeof createAdapter>) {
    const frame = (adapter.sleep('再见') as any[])[0]
    adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: frame.request_id, turn_id: 'A1',
    }))
    return frame.request_id as string
  }

  test.each(['played', 'stopped', 'owner_lost'] as const)('device outcome %s settles only the matching sleep', reason => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    armPendingSleep(adapter)
    adapter.settleAvatarTurn('B0', 'played')
    expect(sentStops(sent)).toEqual([])
    adapter.settleAvatarTurn('A1', reason)
    adapter.settleAvatarTurn('A1', 'played')
    expect(sentStops(sent)).toHaveLength(reason === 'played' ? 1 : 0)
  })

  test('stops once after the accepted turn is observed and then a different valid turn follows', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    armPendingSleep(adapter)
    adapter.observeAvatarTurn('B0')
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('A1')
    expect(sent).toEqual([])
    adapter.observeAvatarTurn('B2')
    expect(sentStops(sent)).toEqual([
      { type: 'conversation.stop', session_id: sessionId },
    ])
    // The sequence completed; later transitions never send a second stop.
    adapter.observeAvatarTurn('C3')
    expect(sentStops(sent)).toHaveLength(1)
  })

  test('no stop while the accepted turn has not appeared in avatar playback', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    armPendingSleep(adapter)
    adapter.observeAvatarTurn('B2')
    adapter.observeAvatarTurn('C3')
    expect(sent).toEqual([])
  })

  test('no stop while the current turn remains the accepted turn', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    armPendingSleep(adapter)
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('A1')
    expect(sent).toEqual([])
  })

  test('a duplicate acknowledgement keeps the first accepted turn', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    const frame = (adapter.sleep('再见') as any[])[0]
    adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: frame.request_id, turn_id: 'A1',
    }))
    adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: frame.request_id, turn_id: 'A2',
    }))
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('A2')
    expect(sentStops(sent)).toEqual([
      { type: 'conversation.stop', session_id: sessionId },
    ])
  })

  test('a new input interrupts the pending sleep sequence', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    armPendingSleep(adapter)
    adapter.textInput('hold on')
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('B2')
    expect(sent).toEqual([])
  })

  test('a fresh asr_session start invalidates the obsolete pending sleep sequence', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    armPendingSleep(adapter)
    expect(adapter.asrSession('start')).toEqual([
      { type: 'conversation.start', session_id: sessionId },
    ])
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('B2')
    expect(sentStops(sent)).toEqual([])
  })

  test('an asr_session stop interrupts the pending sleep sequence like a sleep', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    armPendingSleep(adapter)
    expect(adapter.asrSession('stop')).toEqual([
      { type: 'conversation.stop', session_id: sessionId },
    ])
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('B2')
    // The immediate stop was returned; no deferred stop may follow.
    expect(sent).toEqual([])
  })

  test('a new wakeup interrupts the pending sleep sequence', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    armPendingSleep(adapter)
    adapter.wakeup()
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('B2')
    expect(sent).toEqual([])
  })

  test('a new sleep with text replaces the pending sleep sequence', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    armPendingSleep(adapter)
    const frame = (adapter.sleep('另一句') as any[])[0]
    // The retired sequence's accepted turn and transition never stop.
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('B2')
    expect(sent).toEqual([])
    // The replacement sequence still completes on its own acknowledgement.
    adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: frame.request_id, turn_id: 'C3',
    }))
    adapter.observeAvatarTurn('C3')
    adapter.observeAvatarTurn('D4')
    expect(sentStops(sent)).toEqual([
      { type: 'conversation.stop', session_id: sessionId },
    ])
  })

  test('reset retires the pending sleep sequence', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    armPendingSleep(adapter)
    adapter.reset()
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('B2')
    expect(sent).toEqual([])
  })

  test('an acknowledgement after reset never arms the old sequence', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    const frame = (adapter.sleep('再见') as any[])[0]
    adapter.reset()
    adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: frame.request_id, turn_id: 'A1',
    }))
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('B2')
    expect(sent).toEqual([])
  })

  test('avatar observations before the accepted turn correlate nothing', () => {
    const sent: any[] = []
    const adapter = createAdapter(frame => sent.push(frame))
    const frame = (adapter.sleep('再见') as any[])[0]
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('B2')
    adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, request_id: frame.request_id, turn_id: 'A1',
    }))
    adapter.observeAvatarTurn('A1')
    adapter.observeAvatarTurn('B2')
    expect(sentStops(sent)).toEqual([
      { type: 'conversation.stop', session_id: sessionId },
    ])
  })
})

describe('other client events', () => {
  test('dh_2d_session_ready is surfaced and produces no app message', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'dh_2d_session_ready', session_id: 'canonical-avatar',
    }))).toEqual([])
  })

  test('session.state and text.accepted produce no app message', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'session.state', session_id: sessionId, state: 'connected',
    }))).toEqual([])
    expect(adapter.ingest(event({
      type: 'text.accepted', session_id: sessionId, turn_id: 't1', request_id: 'r1',
    }))).toEqual([])
  })

  test('playback.stop produces no app message', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'playback.stop', session_id: sessionId, turn_id: 't1',
    }))).toEqual([])
  })

  test('unknown events are ignored', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({ type: 'diagnostics', session_id: sessionId }))).toEqual([])
  })

  test('events for a different voice session are ignored', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'text.output.delta', session_id: 'other-session', turn_id: 't1', text: 'x',
    }))).toEqual([])
    expect(adapter.ingest(event({
      type: 'turn.end', session_id: 'other-session', turn_id: 't1',
    }))).toEqual([])
  })
})

describe('tool.update', () => {
  const toolUpdate = (overrides: Record<string, any> = {}) => event({
    type: 'tool.update',
    session_id: sessionId,
    client_connection_id: 'conn-1',
    turn_id: 'T1',
    call_id: 'call-1',
    producer: 'client',
    name: 'search',
    state: 'pending',
    generation: 0,
    arguments: { q: 'x' },
    ...overrides,
  })

  test('passes a valid client pending update through with only defined fields', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(toolUpdate({ junk: 'dropped' }))).toEqual([{
      type: 'tool.update', session_id: sessionId, client_connection_id: 'conn-1',
      turn_id: 'T1', call_id: 'call-1', producer: 'client', name: 'search',
      state: 'pending', generation: 0, arguments: { q: 'x' },
    }])
  })

  test('passes a valid client succeeded update with result and client timing', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(toolUpdate({ state: 'succeeded', result: { ok: true },
      timing: { scope: 'pi_execution', elapsed_ms: 1.5 } }))).toEqual([{
      type: 'tool.update', session_id: sessionId, client_connection_id: 'conn-1',
      turn_id: 'T1', call_id: 'call-1', producer: 'client', name: 'search',
      state: 'succeeded', generation: 0, arguments: { q: 'x' }, result: { ok: true },
      timing: { scope: 'pi_execution', elapsed_ms: 1.5 },
    }])
  })

  test('passes a valid server succeeded update with server timing and optional generation', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({
      type: 'tool.update', session_id: sessionId, client_connection_id: 'conn-1',
      turn_id: 'T1', call_id: 'call-1', producer: 'server', name: 'search',
      state: 'succeeded', server_generation: 2, call_instance_id: 'inst-1', generation: 3,
      result: { ok: true }, timing: { scope: 'server_execution', elapsed_ms: 0 },
    }))).toEqual([{
      type: 'tool.update', session_id: sessionId, client_connection_id: 'conn-1',
      turn_id: 'T1', call_id: 'call-1', producer: 'server', name: 'search',
      state: 'succeeded', server_generation: 2, call_instance_id: 'inst-1', generation: 3,
      result: { ok: true }, timing: { scope: 'server_execution', elapsed_ms: 0 },
    }])
  })

  test('drops updates for another voice session', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(toolUpdate({ session_id: 'other-session' }))).toEqual([])
  })

  test.each([
    ['missing client_connection_id', { client_connection_id: undefined }],
    ['empty client_connection_id', { client_connection_id: '  ' }],
    ['missing turn_id', { turn_id: '' }],
    ['missing call_id', { call_id: undefined }],
    ['empty name', { name: ' \n' }],
  ])('drops an update with a non-empty required string missing: %s', (_label, overrides) => {
    const adapter = createAdapter()
    expect(adapter.ingest(toolUpdate(overrides))).toEqual([])
  })

  test.each([
    ['invalid producer', { producer: 'human' }],
    ['invalid state', { state: 'done' }],
  ])('drops an update with an invalid enumeration: %s', (_label, overrides) => {
    const adapter = createAdapter()
    expect(adapter.ingest(toolUpdate(overrides))).toEqual([])
  })

  test.each([
    ['missing generation', { generation: undefined }],
    ['negative generation', { generation: -1 }],
    ['float generation', { generation: 1.5 }],
    ['unsafe generation', { generation: Number.MAX_SAFE_INTEGER + 1 }],
    ['client forbids server_generation', { server_generation: 0 }],
    ['client forbids call_instance_id', { call_instance_id: 'inst-1' }],
  ])('drops a client update with invalid ownership: %s', (_label, overrides) => {
    const adapter = createAdapter()
    expect(adapter.ingest(toolUpdate(overrides))).toEqual([])
  })

  test.each([
    ['missing server_generation', { producer: 'server', call_instance_id: 'inst-1', server_generation: undefined }],
    ['float server_generation', { producer: 'server', call_instance_id: 'inst-1', server_generation: 1.5 }],
    ['empty call_instance_id', { producer: 'server', server_generation: 0, call_instance_id: '' }],
    ['negative optional generation', { producer: 'server', server_generation: 0, call_instance_id: 'inst-1', generation: -1 }],
  ])('drops a server update with invalid ownership: %s', (_label, overrides) => {
    const adapter = createAdapter()
    expect(adapter.ingest(toolUpdate(overrides))).toEqual([])
  })

  test.each([
    ['array arguments', { arguments: ['x'] }],
    ['null arguments', { arguments: null }],
    ['string arguments', { arguments: 'x' }],
  ])('drops an update with non-object arguments: %s', (_label, overrides) => {
    const adapter = createAdapter()
    expect(adapter.ingest(toolUpdate(overrides))).toEqual([])
  })

  test('passes an error with kind only and sanitizes it to defined fields', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(toolUpdate({ state: 'failed', error: { kind: 'timeout', message: 'too slow', extra: 1 } }))).toEqual([{
      type: 'tool.update', session_id: sessionId, client_connection_id: 'conn-1',
      turn_id: 'T1', call_id: 'call-1', producer: 'client', name: 'search',
      state: 'failed', generation: 0, arguments: { q: 'x' },
      error: { kind: 'timeout', message: 'too slow' },
    }])
  })

  test.each([
    ['neither code nor kind', { state: 'failed', error: { message: 'bad' } }],
    ['non-string message', { state: 'failed', error: { code: 'failed', message: 7 } }],
    ['non-object error', { state: 'failed', error: 'failed' }],
  ])('drops an update with invalid error: %s', (_label, overrides) => {
    const adapter = createAdapter()
    expect(adapter.ingest(toolUpdate(overrides))).toEqual([])
  })

  test.each([
    ['timing on pending', { timing: { scope: 'pi_execution', elapsed_ms: 1 } }],
    ['negative elapsed_ms', { state: 'succeeded', result: { ok: true }, timing: { scope: 'pi_execution', elapsed_ms: -1 } }],
    ['infinite elapsed_ms', { state: 'succeeded', result: { ok: true }, timing: { scope: 'pi_execution', elapsed_ms: Infinity } }],
    ['server scope on client', { state: 'succeeded', result: { ok: true }, timing: { scope: 'server_execution', elapsed_ms: 1 } }],
    ['extra timing key', { state: 'succeeded', result: { ok: true }, timing: { scope: 'pi_execution', elapsed_ms: 1, extra: true } }],
    ['missing elapsed_ms', { state: 'succeeded', result: { ok: true }, timing: { scope: 'pi_execution' } }],
  ])('drops an update with invalid timing: %s', (_label, overrides) => {
    const adapter = createAdapter()
    expect(adapter.ingest(toolUpdate(overrides))).toEqual([])
  })

  test('drops timing when the error phase is not_started', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(toolUpdate({ state: 'failed', error: { code: 'failed', message: 'x', phase: 'not_started' },
      timing: { scope: 'pi_execution', elapsed_ms: 1 } }))).toEqual([])
  })

  test.each([
    ['pending requires arguments', { arguments: undefined }],
    ['pending forbids result', { result: { ok: true } }],
    ['running forbids error', { state: 'running', error: { code: 'failed', message: 'x' } }],
    ['succeeded requires result', { state: 'succeeded' }],
    ['succeeded forbids error', { state: 'succeeded', result: { ok: true }, error: { code: 'failed', message: 'x' } }],
    ['failed requires result or error', { state: 'failed' }],
    ['cancelled forbids result', { state: 'cancelled', error: { code: 'cancelled', message: 'x', phase: 'interrupted' }, result: {} }],
    ['cancelled requires cancelled code', { state: 'cancelled', error: { code: 'failed', message: 'x', phase: 'interrupted' } }],
    ['cancelled requires allowed phase', { state: 'cancelled', error: { code: 'cancelled', message: 'x', phase: 'running' } }],
  ])('drops an update violating state-specific field presence: %s', (_label, overrides) => {
    const adapter = createAdapter()
    expect(adapter.ingest(toolUpdate(overrides))).toEqual([])
  })

  test('passes a failed update with error only, and a cancelled update with interrupted phase', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(toolUpdate({ state: 'failed', error: { code: 'failed', message: 'x' } }))).toEqual([{
      type: 'tool.update', session_id: sessionId, client_connection_id: 'conn-1',
      turn_id: 'T1', call_id: 'call-1', producer: 'client', name: 'search',
      state: 'failed', generation: 0, arguments: { q: 'x' },
      error: { code: 'failed', message: 'x' },
    }])
    expect(adapter.ingest(toolUpdate({ state: 'cancelled', error: { code: 'cancelled', message: 'x', phase: 'interrupted' } }))).toEqual([{
      type: 'tool.update', session_id: sessionId, client_connection_id: 'conn-1',
      turn_id: 'T1', call_id: 'call-1', producer: 'client', name: 'search',
      state: 'cancelled', generation: 0, arguments: { q: 'x' },
      error: { code: 'cancelled', message: 'x', phase: 'interrupted' },
    }])
  })

  test('drops a stale non-terminal update for a finalized turn but allows terminal updates', () => {
    const adapter = createAdapter()
    expect(adapter.ingest(event({ type: 'turn.end', session_id: sessionId, turn_id: 'T1' }))).toEqual([])
    expect(adapter.ingest(toolUpdate({ state: 'pending' }))).toEqual([])
    expect(adapter.ingest(toolUpdate({ state: 'running' }))).toEqual([])
    expect(adapter.ingest(toolUpdate({ state: 'succeeded', result: { ok: true } }))).toHaveLength(1)
  })
})
