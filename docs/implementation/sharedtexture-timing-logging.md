# Shared-texture timing evidence

This is opt-in diagnostic logging, not a presentation measurement. No media
protocol, pacing, GPU waits, output copying or reference-retirement rules change.

## Renderer

Set the existing `DH2D_FRAME_TRACE=true` in an independently authorized renderer
launch. The existing worker writes `[frame-trace]` JSON batches. Local attachment
acceptance and the first active output of a different nonempty turn request the
existing capture window (default unchanged); no RTC connection is needed.
Capture remains best-effort, with existing loss counters, ring capacity, trigger
suppression and history/post-window behavior. This is not continuous logging.
Do not extend windows or retry captures to manufacture complete evidence.

- `local.output`: `acquisition_begin_ns` / `acquired_ns` bracket the selected
  playback source's `next_local_result()`; this is an acquisition-call interval,
  not necessarily the neural queue-dequeue timestamp. `source_kind` distinguishes
  neural and file output. `compose_begin_ns` / `compose_end_ns` bracket native
  compose return, not GPU-only elapsed execution. `produced_ns` keeps its existing
  post-compose-and-input-release meaning.
- `local.frame.send_begin` / `send_end`: bracket the actual FRAME send, separately
  from STATE. They connect renderer output to session/generation/attachment,
  allocation, sequence and output PCM sample range.

Join local output to FRAME mapping by target + allocation + renderer frame +
`produced_ns`, never renderer ordinal alone. All explicit `*_ns` fields above use
host `time.monotonic_ns()`. The recorder's `mono_ns` describes recording time, not
an earlier boundary. Preserve boot/process/release provenance externally. The
existing optional dependency trace can supply neural `OUTPUT_GET` and lineage.

## SDK Electron renderer/preload

`MTAI_TEXTURE_TRACE=1` at Electron launch enables Chromium renderer
`console.timeStamp` markers named `mtai.texture {JSON}`. This uses the existing
non-sandboxed SDK preload; it adds no page-controlled switch or diagnostic IPC.
Enabling a launch flag does not itself authorize a restart.

Externally capture Chromium trace categories supporting TimeStamp events (query
categories on the actual build; commonly `devtools.timeline`), plus applicable
compositor/Viz/GPU categories for investigation. Verify a marker is present before
relying on a capture. Markers are not console text logs and are not persisted
without a trace collector. No collector automatically starts in the app.

Each marker carries existing full texture identity; BigInts are decimal strings.
Stages: shared-texture callback `receiver.entry`, validated receive,
`copy.begin/end` around `texImage2D`, `draw.begin/end` around `drawArrays`, and
`submission.healthy` after source close/release before submitted IPC. Bootstrap
sequence zero is excluded; retained-cover resize does not emit a new-frame draw.
Failure may leave a begin without an end. Even draw return may precede WebGL
error checking; only healthy submission records the completed healthy path.

`performanceMs` and `timeOriginMs` belong to that renderer performance context.
They are NOT native CLOCK_MONOTONIC nanoseconds. Retain Chromium's own marker
trace timestamps and separately evidenced bracketed cross-clock calibration.
Identity provides association, not clock synchronization.

## SDK main process

`installAvatarHost(window, { socketPath, nativeAddonPath, diagnostics })` optionally
accepts a synchronous observer. It records eligible callback delivery (after
native B scheduling, NOT socket receipt), import/transfer call boundaries, and
the existing exact native submission-receipt sample. The same observer also
records `references.released`, `main.release.complete`, and
`reuse.send.begin` / `reuse.send.end` to identify which custody prerequisite
finishes last. `reuse.send.end` means the control-submission callback returned,
not that the producer received the ACK. Failed release/send produces no success
marker for that operation. These events do not change the custody join.
Native samples appear as
lossless `detail.monotonicNs`; FRAME renderer/production/sample fields are on the
eligible event. Do not subtract Node performance samples from native clocks.

The observer must return promptly, without blocking I/O or retaining media
resources. Exceptions are isolated, but arbitrary observer blocking cannot be
prevented. There is deliberately **no default main-process sink**; an unchanged
app does not collect these optional main events. The preload's Chromium marker
sink is not used in Node main. No new recorder/queue is introduced.

## Not established

These records do not provide compositor presentation or physical visibility.
A Chromium trace must show a causal frame/surface/token linkage from our marked
draw to actual presentation feedback. Nearby frame events, rAF, draw return,
FRAME/ACK or `frameApplied` are not that proof. If no usable linkage exists,
presentation latency stays unavailable and needs a separate diagnostic hook.
No latency number or live qualification follows from device-free tests.

## Test migration

Removed two exact `FrameCover.submit` argument-shape assertions from receiver
regressions: internal callback wiring, not output laws. Their cleanup-before-
submission and replacement-attachment laws remain; diagnostic identity is tested
through observable emitted events. No tests were deleted or skipped.
