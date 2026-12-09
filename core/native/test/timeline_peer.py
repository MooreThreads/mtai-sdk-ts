"""Python v3 local-media SEQPACKET peer for composed SDK worker lifecycle tests.

Explicitly supports two peer engines selected via --peer:
- broker: real renderer LocalMediaBroker + AsyncSeqpacketConnection + AudioTimeline
  (requires --renderer-src pointing at renderer/src).
- standalone: minimal stdlib v3 SEQPACKET peer for running the SDK standalone.
"""
import argparse
import array
import asyncio
import json
import os
from pathlib import Path
import queue
import socket
import struct
import sys


MAGIC = b'D2LM'
VERSION = 3
HEADER = struct.Struct('<4sHHQ')
ABGR8888 = 0x34324241
KIND_ATTACH = 1
KIND_LAYOUT = 2
KIND_READY = 3
KIND_ATTACHED = 4
KIND_EOS = 8
KIND_AUDIO = 13
KIND_PICTURE = 14
KIND_OUTPUT_POSITION = 15
KIND_PICTURE_RELEASED = 16


def emit(event):
    print(json.dumps(event), flush=True)


def make_memfd(name, payload):
    fd = os.memfd_create(name, os.MFD_CLOEXEC)
    os.ftruncate(fd, 64)
    os.pwrite(fd, payload, 0)
    return fd


def pack_str(value):
    raw = value.encode('utf-8')
    return struct.pack('<I', len(raw)) + raw


def pack_target(session_id, generation, attachment):
    return pack_str(session_id) + pack_str(generation) + pack_str(attachment)


def pack_record(kind, target_bytes, body=b''):
    payload = target_bytes + body
    return HEADER.pack(MAGIC, VERSION, kind, len(payload)) + payload


def pack_layout(target_bytes, allocation):
    body = struct.pack(
        '<QIIIQQQQBBIHH',
        allocation, 4, 4, ABGR8888, 16, 0, 0, 64, 1, 1, 16000, 1, 1,
    )
    return pack_record(KIND_LAYOUT, target_bytes, body)


def pack_audio(target_bytes, sample_start, pcm):
    body = struct.pack('<QQQ', sample_start, len(pcm) // 2, len(pcm)) + pcm
    return pack_record(KIND_AUDIO, target_bytes, body)


def pack_picture(target_bytes, sequence, allocation, sample_position):
    body = struct.pack('<QQQ', sequence, allocation, sample_position)
    return pack_record(KIND_PICTURE, target_bytes, body)


def pack_eos(target_bytes, last_sequence, total_samples):
    body = struct.pack('<QQ', last_sequence, total_samples)
    return pack_record(KIND_EOS, target_bytes, body)


def read_str(buf, offset):
    length, = struct.unpack_from('<I', buf, offset)
    offset += 4
    return buf[offset:offset + length].decode('utf-8'), offset + length


def decode_record(data):
    magic, version, kind, body_len = HEADER.unpack_from(data, 0)
    assert magic == MAGIC and version == VERSION, (magic, version)
    assert len(data) == HEADER.size + body_len
    offset = HEADER.size
    sid, offset = read_str(data, offset)
    gen, offset = read_str(data, offset)
    att, offset = read_str(data, offset)
    target = (sid, gen, att)
    fields = {}
    if kind == KIND_READY:
        fields['allocation'], = struct.unpack_from('<Q', data, offset)
    elif kind == KIND_OUTPUT_POSITION:
        pos, obs, valid = struct.unpack_from('<QQB', data, offset)
        fields = {'samplePosition': pos, 'observedNs': obs, 'valid': bool(valid)}
    elif kind == KIND_PICTURE_RELEASED:
        seq, alloc, receipt = struct.unpack_from('<QQQ', data, offset)
        fields = {'sequence': seq, 'allocation': alloc, 'submissionReceiptNs': receipt}
    return kind, target, fields


def send_with_fd(sock, payload, fd):
    ancdata = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [fd]))]
    sock.sendmsg([payload], ancdata)


def probe_seqpacket_capacity(record_len):
    """Measure the exact host AF_UNIX SOCK_SEQPACKET queue capacity for record_len packets."""
    rx, tx = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    try:
        tx.setblocking(False)
        payload = b'\x00' * record_len
        count = 0
        while True:
            try:
                tx.send(payload)
                count += 1
            except BlockingIOError:
                return count
    finally:
        rx.close()
        tx.close()


def backpressure_picture_count(target_bytes):
    # PICTURE_RELEASED body is 3 * u64 = 24 bytes; send strictly past host SEQPACKET capacity.
    record_len = HEADER.size + len(target_bytes) + 24
    cap = probe_seqpacket_capacity(record_len)
    return ((cap + 64 + 1) // 2) * 2
def recv_record(sock):
    data = sock.recv(65536)
    if not data:
        return None
    return decode_record(data)


async def run_broker_mode(socket_path, mode, renderer_src):
    if not (renderer_src / 'local_media' / 'broker.py').is_file():
        raise FileNotFoundError(f'LocalMediaBroker not found under {renderer_src}')
    sys.path.insert(0, str(renderer_src))
    from local_media.broker import LocalMediaBroker
    from local_media.protocol import Kind, Message
    from local_media.source import OutputExport, OutputFrame
    from local_media.timeline import PlaybackAdmission, PlaybackOutcome, PlaybackOutput
    from local_media.transport import AsyncSeqpacketConnection

    loop = asyncio.get_running_loop()
    done_event = asyncio.Event()
    attached_conn = [None]
    audio_sent = asyncio.Event()
    receive_resumed = asyncio.Event()
    ready_seen = [0]
    drained_records = [0]
    closed_after_eos = [False]
    closed_before_eos = [False]
    backpressure_started = [False]

    orig_send = AsyncSeqpacketConnection.send
    orig_send_if_current = AsyncSeqpacketConnection.send_if_current
    orig_recv = AsyncSeqpacketConnection.receive

    async def hooked_send(self, message, descriptor=None):
        await orig_send(self, message, descriptor)
        if mode == 'post-eos-eof' and message.kind == Kind.EOS:
            closed_after_eos[0] = True
            self.close()
            done_event.set()
        elif mode == 'pre-eos-eof' and message.kind == Kind.ATTACHED:
            closed_before_eos[0] = True
            self.close()
            done_event.set()
        elif mode == 'backpressure-finish' and message.kind == Kind.ATTACHED:
            attached_conn[0] = self

    async def hooked_send_if_current(self, message, *, current=None, descriptor=None):
        kwargs = {'descriptor': descriptor}
        if current is not None:
            kwargs['current'] = current
        sent = await orig_send_if_current(self, message, **kwargs)
        if sent and mode == 'backpressure-finish' and message.kind == Kind.AUDIO:
            if message.fields['sampleStart'] + message.fields['sampleCount'] >= 3:
                audio_sent.set()
        return sent

    async def hooked_recv(self):
        if mode == 'backpressure-finish' and ready_seen[0] >= 2:
            await receive_resumed.wait()
            while True:
                rec = await orig_recv(self)
                if rec is None:
                    return None
                with rec:
                    drained_records[0] += 1
        rec = await orig_recv(self)
        if mode == 'backpressure-finish' and rec is not None and rec.record.kind == Kind.READY:
            ready_seen[0] += 1
        return rec

    AsyncSeqpacketConnection.send = hooked_send
    AsyncSeqpacketConnection.send_if_current = hooked_send_if_current
    AsyncSeqpacketConnection.receive = hooked_recv

    class OwnedSource:
        def __init__(self):
            self.fd_a = make_memfd('timeline-broker-A', b'rgba')
            self.fd_b = make_memfd('timeline-broker-B', b'ARGB')
            self.layout = dict(
                allocation=7, width=4, height=4, fourcc=ABGR8888,
                stride=16, offset=0, modifier=0, extent=64,
                rowOrigin=1, colorSpace=1, sampleRate=16000, channels=1, sampleFormat=1,
            )
            self.frames = queue.Queue()
            self.closed = False

        def export(self):
            return (
                OutputExport(dict(self.layout, allocation=7), os.dup(self.fd_a)),
                OutputExport(dict(self.layout, allocation=8), os.dup(self.fd_b)),
            )

        def read(self, allocation, due=None):
            return self.frames.get()

        def update_picture_position(self, due):
            pass

        def release_slot_state(self, allocation):
            pass

        def cancel(self):
            self.frames.put(None)
            loop.call_soon_threadsafe(done_event.set)

        def close(self):
            if not self.closed:
                self.closed = True
                os.close(self.fd_a)
                os.close(self.fd_b)

    source = OwnedSource()

    async def drive_backpressure(attachment):
        await audio_sent.wait()
        conn = attached_conn[0]
        assert conn is not None
        target = attachment.target
        total_pictures = backpressure_picture_count(
            pack_target(target.session_id, target.generation, target.attachment)
        )
        for seq in range(1, total_pictures + 1):
            alloc = 7 if (seq % 2 == 1) else 8
            await orig_send(conn, Message(Kind.PICTURE, target, {
                'allocation': alloc, 'sequence': seq, 'samplePosition': 0,
            }))
            if seq % 2 == 0:
                emit({'event': 'batch_sent', 'through': seq})
                cmd = await asyncio.to_thread(sys.stdin.readline)
                assert cmd.strip() == 'next', f'unexpected command: {cmd!r}'
        await orig_send(conn, Message(Kind.EOS, target, {
            'lastSequence': total_pictures, 'totalSamples': 3,
        }))
        emit({'event': 'eos_sent', 'lastSequence': total_pictures, 'totalRecords': total_pictures + 1})
        cmd = await asyncio.to_thread(sys.stdin.readline)
        assert cmd.strip() == 'drain_socket', f'unexpected command: {cmd!r}'
        receive_resumed.set()

    bp_task = [None]

    class Session:
        def __init__(self):
            self.sample_rate = 16000
            self.messages = asyncio.Queue()
            self.attachment = None

        async def prepare_local_output(self, attachment):
            self.attachment = attachment
            return source

        async def accept_local_receiver(self, attachment):
            timeline = attachment.timeline
            output = PlaybackOutput('turn-1', 1)
            pcm = b'\x01\x00\x02\x00\x03\x00'
            stamp = timeline.select(pcm, active=True, turn='turn-1', output=output, file_audio=True)
            timeline.conclude(output)
            if mode == 'broker-drain':
                for idx in (1, 2):
                    source.frames.put(OutputFrame(
                        renderer_frame=idx, produced_ns=idx, pcm=b'',
                        turn_id='turn-1', audio_active=True, timeline_stamp=stamp,
                    ))
                source.frames.put(None)
            elif mode == 'hold-pictures':
                for idx in (1, 2):
                    source.frames.put(OutputFrame(
                        renderer_frame=idx, produced_ns=idx, pcm=b'',
                        turn_id='turn-1', audio_active=True, timeline_stamp=stamp,
                    ))
            elif mode == 'post-eos-eof':
                source.frames.put(None)
            elif mode == 'backpressure-finish' and not backpressure_started[0]:
                backpressure_started[0] = True
                bp_task[0] = asyncio.create_task(drive_backpressure(attachment))

        def fence_local_output(self, attachment):
            pass

        async def release_local_output(self, attachment):
            pass

    session = Session()

    class Manager:
        def _active_session(self, session_id):
            return session if session_id == 'dh' else None

    broker = LocalMediaBroker(Manager(), socket_path)
    broker.start()
    emit({'event': 'listening', 'engine': 'broker'})
    try:
        await done_event.wait()
        if bp_task[0] is not None:
            await bp_task[0]
    finally:
        AsyncSeqpacketConnection.send = orig_send
        AsyncSeqpacketConnection.send_if_current = orig_send_if_current
        AsyncSeqpacketConnection.receive = orig_recv
        await broker.close()
        source.close()

    admissions = []
    outcomes = []
    while not session.messages.empty():
        msg = session.messages.get_nowait()
        if isinstance(msg, PlaybackAdmission):
            admissions.append({'turn': msg.turn, 'attachment': msg.attachment, 'instance': msg.instance})
        elif isinstance(msg, PlaybackOutcome):
            outcomes.append({'turn': msg.turn, 'result': msg.result, 'attachment': msg.attachment, 'instance': msg.instance})
    tl = session.attachment.timeline if session.attachment is not None else None
    report = {
        'event': 'done',
        'engine': 'broker',
        'admissions': admissions,
        'outcomes': outcomes,
        'played': tl.played if tl is not None else None,
        'committed': tl.committed if tl is not None else None,
        'eof': True,
    }
    if mode == 'backpressure-finish':
        report['drainedRecords'] = drained_records[0]
    if mode == 'post-eos-eof':
        report['closedAfterEos'] = closed_after_eos[0]
    if mode == 'pre-eos-eof':
        report['closedBeforeEos'] = closed_before_eos[0]
    emit(report)


def run_raw_mode(socket_path, mode):
    fd_a = make_memfd('timeline-raw-A', b'rgba')
    fd_b = make_memfd('timeline-raw-B', b'ARGB')
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
    try:
        srv.bind(str(socket_path))
        srv.listen(1)
        emit({'event': 'listening', 'engine': 'standalone'})
        peer, _ = srv.accept()
        try:
            kind, target, _ = recv_record(peer)
            assert kind == KIND_ATTACH, kind
            target_bytes = pack_target(*target)
            send_with_fd(peer, pack_layout(target_bytes, 7), fd_a)
            send_with_fd(peer, pack_layout(target_bytes, 8), fd_b)

            ready = set()
            while len(ready) < 2:
                rec = recv_record(peer)
                assert rec is not None and rec[0] == KIND_READY, rec
                ready.add(rec[2]['allocation'])
            assert ready == {7, 8}, ready
            peer.send(pack_record(KIND_ATTACHED, target_bytes, struct.pack('<Q', 7)))

            if mode == 'pre-eos-eof':
                peer.close()
                emit({'event': 'done', 'engine': 'standalone', 'closedBeforeEos': True})
                return

            pcm = b'\x01\x00\x02\x00\x03\x00'
            peer.send(pack_audio(target_bytes, 0, pcm))

            if mode == 'broker-drain':
                peer.send(pack_picture(target_bytes, 1, 7, 0))
                peer.send(pack_picture(target_bytes, 2, 8, 0))
                released = 0
                positions = []
                while released < 2:
                    rec = recv_record(peer)
                    assert rec is not None, 'unexpected EOF before picture release'
                    if rec[0] == KIND_PICTURE_RELEASED:
                        released += 1
                    elif rec[0] == KIND_OUTPUT_POSITION:
                        positions.append(rec[2])
                peer.send(pack_eos(target_bytes, 2, 3))
                while True:
                    rec = recv_record(peer)
                    if rec is None:
                        break
                    if rec[0] == KIND_OUTPUT_POSITION:
                        positions.append(rec[2])
                terminal_hits = [p for p in positions if p['valid'] and p['samplePosition'] >= 3]
                emit({
                    'event': 'done',
                    'engine': 'standalone',
                    'terminalPositionBeforeEof': bool(terminal_hits),
                    'played': max((p['samplePosition'] for p in positions if p['valid']), default=0),
                    'committed': 3,
                    'eof': True,
                })
                return

            if mode == 'hold-pictures':
                peer.send(pack_picture(target_bytes, 1, 7, 0))
                peer.send(pack_picture(target_bytes, 2, 8, 0))
                peer.send(pack_eos(target_bytes, 2, 3))
                while recv_record(peer) is not None:
                    pass
                emit({'event': 'done', 'engine': 'standalone', 'eof': True})
                return

            if mode == 'backpressure-finish':
                total_pictures = backpressure_picture_count(target_bytes)
                for seq in range(1, total_pictures + 1):
                    alloc = 7 if (seq % 2 == 1) else 8
                    peer.send(pack_picture(target_bytes, seq, alloc, 0))
                    if seq % 2 == 0:
                        emit({'event': 'batch_sent', 'through': seq})
                        cmd = sys.stdin.readline().strip()
                        assert cmd == 'next', f'unexpected command: {cmd!r}'
                peer.send(pack_eos(target_bytes, total_pictures, 3))
                emit({'event': 'eos_sent', 'lastSequence': total_pictures, 'totalRecords': total_pictures + 1})
                cmd = sys.stdin.readline().strip()
                assert cmd == 'drain_socket', f'unexpected command: {cmd!r}'
                drained_records = 0
                while recv_record(peer) is not None:
                    drained_records += 1
                emit({'event': 'done', 'engine': 'standalone', 'drainedRecords': drained_records, 'eof': True})
                return

            if mode == 'post-eos-eof':
                peer.send(pack_eos(target_bytes, 0, 3))
                peer.close()
                emit({'event': 'done', 'engine': 'standalone', 'closedAfterEos': True})
                return

            raise ValueError(f'unknown mode: {mode}')
        finally:
            peer.close()
    finally:
        srv.close()
        os.close(fd_a)
        os.close(fd_b)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--socket', required=True)
    parser.add_argument('--peer', required=True, choices=['broker', 'standalone'])
    parser.add_argument('--mode', required=True,
                        choices=['broker-drain', 'hold-pictures', 'backpressure-finish', 'post-eos-eof', 'pre-eos-eof'])
    parser.add_argument('--renderer-src', default='')
    args = parser.parse_args()
    if args.peer == 'broker':
        if not args.renderer_src:
            raise ValueError('--renderer-src is required when --peer broker')
        asyncio.run(run_broker_mode(Path(args.socket), args.mode, Path(args.renderer_src)))
    else:
        run_raw_mode(Path(args.socket), args.mode)


if __name__ == '__main__':
    main()
