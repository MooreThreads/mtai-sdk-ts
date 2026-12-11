'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const addonPath = path.resolve(process.argv[2]);
const peerFlagIndex = process.argv.indexOf('--peer');
const peerMode = peerFlagIndex >= 0 ? process.argv[peerFlagIndex + 1] : 'standalone';
assert.ok(peerMode === 'broker' || peerMode === 'standalone', `expected --peer broker|standalone, got ${peerMode}`);

const addon = require(addonPath);
const { AttachmentRuntime } = require(path.resolve(__dirname, '../../dist/electron/attachmentRuntime.js'));
const { TimelineWorkerHost } = require(path.resolve(__dirname, '../../dist/electron/timelineWorkerHost.js'));
const { decodeLocalMedia } = require(path.resolve(__dirname, '../../dist/voice/localMediaProtocol.js'));

const peerScript = path.resolve(__dirname, 'timeline_peer.py');
const defaultRendererSrc = path.resolve(__dirname, '../../../../renderer/src');
const rendererSrc = process.env.RENDERER_SRC
  ? path.resolve(process.env.RENDERER_SRC)
  : defaultRendererSrc;
if (peerMode === 'broker') {
  assert.ok(
    fs.existsSync(path.join(rendererSrc, 'local_media', 'broker.py')),
    `--peer broker requires renderer/src/local_media/broker.py under ${rendererSrc}`,
  );
}

const attachment = {
  conversationSessionId: 'voice',
  dh2dSessionId: 'dh',
  generation: 'g',
  attachment: 'a',
  localMediaVersion: 3,
};

function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}

const nextTick = () => new Promise(resolve => setImmediate(resolve));

async function startPeer(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtai-timeline-peer-'));
  fs.chmodSync(dir, 0o700);
  const socketPath = path.join(dir, 'output.sock');
  const args = [peerScript, '--socket', socketPath, '--peer', peerMode, '--mode', mode];
  if (peerMode === 'broker') args.push('--renderer-src', rendererSrc);
  const child = spawn('python3', args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });

  const lines = readline.createInterface({ input: child.stdout });
  const queued = [];
  const waiters = [];
  lines.on('line', line => {
    const parsed = JSON.parse(line);
    if (waiters.length) waiters.shift()(parsed);
    else queued.push(parsed);
  });

  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`timeline_peer (${peerMode}/${mode}) exited ${code ?? signal}: ${stderr}`));
    });
  });

  async function nextEvent() {
    if (queued.length) return queued.shift();
    return new Promise((resolve, reject) => {
      waiters.push(resolve);
      exited.catch(reject);
    });
  }

  const listening = await nextEvent();
  assert.equal(listening.event, 'listening');
  assert.equal(listening.engine, peerMode);

  return {
    engine: listening.engine,
    socketPath,
    nextEvent,
    sendLine(text) { child.stdin.write(`${text}\n`); },
    exited,
    async cleanup() {
      lines.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
      }
      try { await exited; } catch {}
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function createRuntime(socketPath, options = {}) {
  const events = [];
  const positions = [];
  const allocationFds = new Map();
  const fdByImport = new WeakMap();
  const heldReferences = new Map();
  const pictureWaiters = [];
  const eventWaiters = [];
  let ended = 0;
  const endWaiter = deferred();
  let pictureCount = 0;

  const textures = {
    importSharedTexture(importOptions) {
      const fd = importOptions.textureInfo.handle.nativePixmap.planes[0].fd;
      let released = false;
      const handle = {
        release() {
          if (released) return;
          released = true;
          if (!handle._holdRelease) importOptions.allReferencesReleased();
          else handle._releaseCallback = importOptions.allReferencesReleased;
        },
        _holdRelease: false,
        _releaseCallback: null,
        _fireRelease() {
          if (handle._releaseCallback) {
            const cb = handle._releaseCallback;
            handle._releaseCallback = null;
            cb();
          }
        },
      };
      fdByImport.set(handle, fd);
      return handle;
    },
    async sendSharedTexture({ importedSharedTexture }, message) {
      const fd = fdByImport.get(importedSharedTexture);
      allocationFds.set(message.identity.allocation, fd);
      if (message.identity.sequence === 0n) return;
      pictureCount += 1;
      if (options.holdPictureReferences) {
        importedSharedTexture._holdRelease = true;
        heldReferences.set(message.identity.allocation, () => importedSharedTexture._fireRelease());
      } else if (options.autoSubmitPictures !== false) {
        queueMicrotask(() => runtime.submitted(message.identity, true));
      }
      while (pictureWaiters.length && pictureWaiters[0].target <= pictureCount) {
        pictureWaiters.shift().resolve();
      }
    },
  };

  const destination = {
    frame: 'main-frame',
    async prepare() {},
    outputPosition(_target, samplePosition, valid, observedNs) {
      positions.push({ samplePosition, valid, observedNs });
    },
    async accepted() {},
    async retire() {},
  };

  const runtime = new AttachmentRuntime(
    attachment,
    socketPath,
    addon,
    textures,
    destination,
    event => {
      events.push(event);
      const pending = eventWaiters.splice(0, eventWaiters.length);
      for (const notify of pending) notify(event);
    },
    undefined,
    options.workerAddonPath ?? addonPath,
    () => {
      ended += 1;
      endWaiter.resolve();
    },
  );

  return {
    runtime,
    events,
    positions,
    allocationFds,
    heldReferences,
    get ended() { return ended; },
    get pictureCount() { return pictureCount; },
    onEnd: endWaiter.promise,
    waitPictures(count) {
      if (pictureCount >= count) return Promise.resolve();
      return new Promise(resolve => pictureWaiters.push({ target: count, resolve }));
    },
    waitEvent(predicate) {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise(resolve => {
        const check = event => {
          if (predicate(event)) resolve(event);
          else eventWaiters.push(check);
        };
        eventWaiters.push(check);
      });
    },
  };
}

async function consumeUntil(predicate) {
  const chunks = [];
  while (!predicate()) {
    const bytes = addon.testConsume();
    if (bytes.length) chunks.push(bytes);
    await nextTick();
  }
  return Buffer.concat(chunks);
}

// 1 & 2. Terminal position reaches the Python peer before EOF; real LocalMediaBroker
// settles the final outcome once; both claimed allocation leases survive worker exit
// (witnessed by onEnd, which fires inside worker.once('exit')) until close.
async function gracefulDrainAndTerminalSettlement() {
  const peer = await startPeer('broker-drain');
  const ctx = createRuntime(peer.socketPath);
  try {
    await ctx.runtime.attach();
    await ctx.waitPictures(2);
    const fd7 = ctx.allocationFds.get(7n);
    const fd8 = ctx.allocationFds.get(8n);
    assert.equal(addon.testFdContent(fd7), 'rgba');
    assert.equal(addon.testFdContent(fd8), 'ARGB');

    const pcm = await consumeUntil(() => ctx.ended === 1);
    await ctx.onEnd;
    assert.deepEqual(pcm, Buffer.from([1, 0, 1, 0, 2, 0, 2, 0, 3, 0, 3, 0]));

    const report = await peer.nextEvent();
    await peer.exited;
    assert.equal(report.event, 'done');
    assert.equal(report.engine, peerMode);
    assert.equal(report.eof, true);
    assert.equal(report.played, 3);
    assert.equal(report.committed, 3);
    if (peerMode === 'broker') {
      // Production LocalMediaBroker + AudioTimeline settlement verified once.
      assert.deepEqual(report.outcomes, [
        { turn: 'turn-1', result: 'played', attachment: 'a', instance: 1 },
      ]);
    } else {
      // Standalone wire peer verifies terminal OUTPUT_POSITION arrived before EOF.
      assert.equal(report.terminalPositionBeforeEof, true);
    }

    assert.equal(ctx.ended, 1);
    assert.equal(ctx.events.filter(e => e.type === 'failed').length, 0);
    assert.ok(ctx.positions.some(p => p.samplePosition === 3n && p.valid === true && typeof p.observedNs === 'bigint' && p.observedNs > 0n));

    // onEnd fires strictly inside TimelineWorkerHost's worker.once('exit'); both
    // claimed leases must remain valid in main until AttachmentRuntime.close().
    assert.equal(addon.testFdContent(fd7), 'rgba');
    assert.equal(addon.testFdContent(fd8), 'ARGB');

    await ctx.runtime.close();
    assert.equal(addon.testFdContent(fd7), undefined);
    assert.equal(addon.testFdContent(fd8), undefined);
  } finally {
    await ctx.runtime.close().catch(() => {});
    await peer.cleanup();
  }
}

// 1 (explicit held references surviving proven worker exit).
async function claimedLeasesSurviveWorkerExitUntilReferenceRetirement() {
  if (peerMode === 'broker') {
    // Real LocalMediaBroker waits for PICTURE_RELEASED before EOS, so verify explicit
    // worker exit via TimelineWorkerHost.close() (resolves strictly inside worker.once('exit'))
    // while both retained allocation leases remain held until genuine retirement.
    const peer = await startPeer('hold-pictures');
    const target = { sessionId: 'dh', generation: 'g', attachment: 'a' };
    const leases = new Map();
    const attached = deferred();
    let pictures = 0;
    const twoPictures = deferred();
    const host = new TimelineWorkerHost(
      peer.socketPath,
      addonPath,
      target,
      addon.claimAllocation,
      event => {
        if (event.type === 'layout') {
          const decoded = decodeLocalMedia(event.wire, 3);
          const lease = host.retainAllocation(decoded.allocation);
          leases.set(decoded.allocation, lease);
          host.acceptLayout(decoded.allocation);
        } else if (event.type === 'attached') {
          attached.resolve();
        } else if (event.type === 'picture') {
          pictures += 1;
          if (pictures >= 2) twoPictures.resolve();
        } else if (event.type === 'failed') {
          attached.reject(new Error(event.message));
          twoPictures.reject(new Error(event.message));
        }
      },
    );
    try {
      await attached.promise;
      await twoPictures.promise;
      const lease7 = leases.get(7n);
      const lease8 = leases.get(8n);
      assert.ok(lease7 && lease8);
      assert.equal(addon.testFdContent(lease7.fd), 'rgba');
      assert.equal(addon.testFdContent(lease8.fd), 'ARGB');

      // host.close() resolves strictly inside worker.once('exit', 0), proving the
      // worker thread has exited before either claimed lease is retired.
      await host.close();
      const report = await peer.nextEvent();
      await peer.exited;
      assert.equal(report.event, 'done');
      assert.equal(report.engine, 'broker');
      assert.equal(report.eof, true);

      assert.equal(addon.testFdContent(lease7.fd), 'rgba');
      assert.equal(addon.testFdContent(lease8.fd), 'ARGB');

      lease7.close();
      assert.equal(addon.testFdContent(lease7.fd), undefined);
      assert.equal(addon.testFdContent(lease8.fd), 'ARGB');

      lease8.close();
      assert.equal(addon.testFdContent(lease8.fd), undefined);
    } finally {
      for (const lease of leases.values()) lease.close();
      await host.close().catch(() => {});
      await peer.cleanup();
    }
    return;
  }

  // Standalone peer sends EOS while both GPU picture references are held in
  // AttachmentRuntime/TextureOutput; awaiting ctx.onEnd proves worker.once('exit')
  // has completed before either held GPU reference is retired.
  const peer = await startPeer('hold-pictures');
  const ctx = createRuntime(peer.socketPath, { holdPictureReferences: true });
  try {
    await ctx.runtime.attach();
    await ctx.waitPictures(2);
    const fd7 = ctx.allocationFds.get(7n);
    const fd8 = ctx.allocationFds.get(8n);
    assert.equal(ctx.heldReferences.size, 2);

    const pcm = await consumeUntil(() => ctx.ended === 1);
    await ctx.onEnd;
    assert.deepEqual(pcm, Buffer.from([1, 0, 1, 0, 2, 0, 2, 0, 3, 0, 3, 0]));
    const report = await peer.nextEvent();
    await peer.exited;
    assert.equal(report.event, 'done');
    assert.equal(report.engine, 'standalone');
    assert.equal(report.eof, true);

    // Worker has provably exited (onEnd fired inside worker.once('exit'));
    // both claimed leases remain valid while held GPU references are outstanding.
    assert.equal(addon.testFdContent(fd7), 'rgba');
    assert.equal(addon.testFdContent(fd8), 'ARGB');

    let closed = false;
    const closing = ctx.runtime.close().then(() => { closed = true; });
    await nextTick();
    assert.equal(closed, false);
    assert.equal(addon.testFdContent(fd7), 'rgba');
    assert.equal(addon.testFdContent(fd8), 'ARGB');

    // Releasing only allocation 7 keeps both leases open until allocation 8 also retires.
    ctx.heldReferences.get(7n)();
    await nextTick();
    assert.equal(closed, false);
    assert.equal(addon.testFdContent(fd7), 'rgba');
    assert.equal(addon.testFdContent(fd8), 'ARGB');

    // Releasing allocation 8 completes genuine reference retirement and closes both leases.
    ctx.heldReferences.get(8n)();
    await closing;
    assert.equal(closed, true);
    assert.equal(ctx.ended, 1);
    assert.equal(ctx.events.filter(e => e.type === 'failed').length, 0);
    assert.equal(addon.testFdContent(fd7), undefined);
    assert.equal(addon.testFdContent(fd8), undefined);
  } finally {
    for (const release of ctx.heldReferences.values()) release();
    await ctx.runtime.close().catch(() => {});
    await peer.cleanup();
  }
}

// 3. Abort during backpressured graceful finish joins both owners without
// reporting graceful completion.
async function abortDuringBackpressuredGracefulFinish() {
  const peer = await startPeer('backpressure-finish');
  const ctx = createRuntime(peer.socketPath);
  try {
    await ctx.runtime.attach();
    const fd7 = ctx.allocationFds.get(7n);
    const fd8 = ctx.allocationFds.get(8n);

    let totalRecords = 0;
    while (true) {
      const notice = await peer.nextEvent();
      if (notice.event === 'eos_sent') {
        totalRecords = notice.totalRecords;
        break;
      }
      assert.equal(notice.event, 'batch_sent');
      const seqA = BigInt(notice.through - 1);
      const seqB = BigInt(notice.through);
      await ctx.waitEvent(e => e.type === 'pictureApplied' && e.sequence === seqA);
      await ctx.waitEvent(e => e.type === 'pictureApplied' && e.sequence === seqB);
      peer.sendLine('next');
    }

    // Drain audio while the peer is intentionally not reading its socket:
    // retire(true) enters connection.finish() (backpressured) AND playback.close()
    // runs pw_stream_disconnect() (testAttempts() becomes 1).
    const pcm = await consumeUntil(() =>
      ctx.positions.some(p => p.samplePosition === 3n && p.valid === true && typeof p.observedNs === 'bigint' && p.observedNs > 0n) && addon.testAttempts() >= 1);
    assert.deepEqual(pcm, Buffer.from([1, 0, 1, 0, 2, 0, 2, 0, 3, 0, 3, 0]));

    await nextTick();
    assert.equal(ctx.ended, 0);

    // Abort the backpressured graceful finish: both playback and connection must
    // join cleanly without emitting failed or reporting graceful ended.
    await ctx.runtime.close();
    assert.equal(ctx.ended, 0);
    assert.equal(ctx.events.filter(e => e.type === 'failed').length, 0);
    assert.equal(addon.testFdContent(fd7), undefined);
    assert.equal(addon.testFdContent(fd8), undefined);

    peer.sendLine('drain_socket');
    const report = await peer.nextEvent();
    await peer.exited;
    assert.equal(report.event, 'done');
    assert.equal(report.engine, peerMode);
    assert.equal(report.eof, true);
    // totalRecords = total_pictures PICTURE_RELEASED + 1 terminal OUTPUT_POSITION;
    // receiving strictly fewer proves writes_ was genuinely backpressured when close() aborted finish().
    assert.ok(report.drainedRecords > 0 && report.drainedRecords < totalRecords,
      `expected backpressured partial drain (< ${totalRecords}), got ${report.drainedRecords}`);
  } finally {
    await ctx.runtime.close().catch(() => {});
    await peer.cleanup();
  }
}

// 4a. Post-EOS peer EOF completes gracefully once device drains, with no failure.
async function postEosPeerEofCompletesGracefully() {
  const peer = await startPeer('post-eos-eof');
  const ctx = createRuntime(peer.socketPath);
  try {
    await ctx.runtime.attach();
    const fd7 = ctx.allocationFds.get(7n);
    const fd8 = ctx.allocationFds.get(8n);

    const report = await peer.nextEvent();
    await peer.exited;
    assert.equal(report.event, 'done');
    assert.equal(report.engine, peerMode);
    assert.equal(report.closedAfterEos, true);

    const pcm = await consumeUntil(() => ctx.ended === 1);
    await ctx.onEnd;
    assert.deepEqual(pcm, Buffer.from([1, 0, 1, 0, 2, 0, 2, 0, 3, 0, 3, 0]));
    assert.equal(ctx.ended, 1);
    assert.equal(ctx.events.filter(e => e.type === 'failed').length, 0);
    assert.ok(ctx.positions.some(p => p.samplePosition === 3n && p.valid === true && typeof p.observedNs === 'bigint' && p.observedNs > 0n));

    assert.equal(addon.testFdContent(fd7), 'rgba');
    assert.equal(addon.testFdContent(fd8), 'ARGB');
    await ctx.runtime.close();
    assert.equal(addon.testFdContent(fd7), undefined);
    assert.equal(addon.testFdContent(fd8), undefined);
  } finally {
    await ctx.runtime.close().catch(() => {});
    await peer.cleanup();
  }
}

// 4b. Pre-EOS peer disconnect and unexpected worker crash report failure, never ended.
async function unexpectedWorkerFailureIsDistinctFromGracefulEnd() {
  // Subcase A: peer disconnects before EOS -> worker reports failure, runtime joins cleanly.
  {
    const peer = await startPeer('pre-eos-eof');
    const ctx = createRuntime(peer.socketPath);
    try {
      await ctx.runtime.attach();
      const fd7 = ctx.allocationFds.get(7n);
      const fd8 = ctx.allocationFds.get(8n);
      const failed = await ctx.waitEvent(e => e.type === 'failed');
      assert.match(failed.error.message, /disconnected before EOS/);
      assert.equal(ctx.ended, 0);
      await ctx.runtime.close();
      assert.equal(ctx.ended, 0);
      assert.equal(addon.testFdContent(fd7), undefined);
      assert.equal(addon.testFdContent(fd8), undefined);
      const report = await peer.nextEvent();
      assert.equal(report.engine, peerMode);
      assert.equal(report.closedBeforeEos, true);
      await peer.exited;
    } finally {
      await ctx.runtime.close().catch(() => {});
      await peer.cleanup();
    }
  }

  // Subcase B: worker exits unexpectedly after EOS without acknowledging close ->
  // distinct failed outcome and rejected close, never graceful ended; leases stay
  // alive in main after worker death.
  {
    const wrapperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mtai-worker-crash-'));
    const wrapperPath = path.join(wrapperDir, 'crash-after-eos.cjs');
    fs.writeFileSync(wrapperPath, [
      `const addon = require(${JSON.stringify(addonPath)});`,
      'module.exports = {',
      '  ...addon,',
      '  createConnection(socketPath, attach, callback, version) {',
      '    return addon.createConnection(socketPath, attach, event => {',
      '      callback(event);',
      '      if (event.type === "eos") setImmediate(() => process.exit(2));',
      '    }, version);',
      '  },',
      '};',
    ].join('\n'));
    const peer = await startPeer('post-eos-eof');
    const ctx = createRuntime(peer.socketPath, { workerAddonPath: wrapperPath });
    try {
      await ctx.runtime.attach();
      const fd7 = ctx.allocationFds.get(7n);
      const fd8 = ctx.allocationFds.get(8n);
      const failed = await ctx.waitEvent(e => e.type === 'failed');
      assert.match(failed.error.message, /exited unexpectedly \(2\)/);
      assert.equal(ctx.ended, 0);
      await assert.rejects(ctx.runtime.close(), /exited unexpectedly \(2\)/);
      assert.equal(ctx.ended, 0);
      assert.equal(addon.testFdContent(fd7), 'rgba');
      assert.equal(addon.testFdContent(fd8), 'ARGB');
      const report = await peer.nextEvent();
      assert.equal(report.engine, peerMode);
      await peer.exited;
    } finally {
      await peer.cleanup();
      fs.rmSync(wrapperDir, { recursive: true, force: true });
    }
  }
}

(async () => {
  await gracefulDrainAndTerminalSettlement();
  await claimedLeasesSurviveWorkerExitUntilReferenceRetirement();
  await abortDuringBackpressuredGracefulFinish();
  await postEosPeerEofCompletesGracefully();
  await unexpectedWorkerFailureIsDistinctFromGracefulEnd();
  console.log(`Timeline v3 worker/owner + Python peer (${peerMode}) lifecycle tests passed`);
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
