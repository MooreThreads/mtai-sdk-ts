# Shared-texture double-buffer implementation slice

User approval replaces the previous single-allocation requirement with **exactly two** reusable RGBA destinations. Active wire contract: renderer `docs/local-media-protocol-v2.md`. Protocol v1 is rejected; schemas/kind IDs are unchanged.

One attachment owns the pair, one sequential producer, global sequence/sample/effective-state cursors, one native B clock, one PipeWire playback owner, one receiver and retained WebGL cover. Each allocation is separately reserved before acquisition and protected until its exact genuine reuse ACK. Two occupied allocations stop further acquisition; no additional prefetch queue, startup reserve, drop policy or JS pacing is introduced. Reverse ACK order is supported without forcing alternation.

Bootstrap receives both allocation-specific layout/FD owners. One audio owner and both actual GPU import probes must succeed before either READY. Main/preload acceptance includes allocation and authenticated current target. ATTACHED identifies first-announced allocation and acknowledges the whole pair. Sequence-zero probes are not output/PCM/reuse evidence.

TextureOutput admits two independent publications synchronously in global eligibility order. Successful transfer/main release/healthy submission advance an ordered frameApplied frontier; only applied publications with actual all-reference retirement emit reuse. Retained earlier references do not prevent a later allocation's ACK. Failure/close fences the whole owner and independently joins both imports/transfers/references; failed cleanup does not authorize ACK. Source partial create/export and either native close failure retain appropriate cleanup ownership.

NVP snapshot-first/copy/color/placement, final completed-write glFinish, one native 25 fps clock anchored to the first receipt and scoped stop semantics are preserved. App/client/server/standalone frontend/Pi backend interfaces and code are unchanged. The preceding dirty timing/redundant-work slices are preserved.

## Tests and migrations

Existing system-law tests retain exact paired bytes, source selection, cancellation/cleanup joins, descriptor survival, global state/sample ordering, stop debt, failure fencing and receiver uncertainty. Single-allocation fixture setup migrated to two layouts/probes and two independent retirements; no whole test deleted. Old v1 fixtures remain historical; new independently generated v2 fixtures and explicit v1-rejection cases are active. Cross-language synthetic stream alternates allocation while preserving global sample identity.

Added semantic witnesses cover second create/export failure cleanup, two real memfd/seqpacket publications before ACK1, occupied-slot backpressure, reverse ACK/new publication and stale duplicate rejection, global ordered observations with reversed transfer/reference completion, actual per-allocation import FDs, and two probes before either READY with one audio factory. Fake C ABI extends two simultaneous output owners and independent failed retirement. No live GPU/audio handles are opened by these tests.

Verification uses focused named Python, Jest, TypeScript, fake native protocol/clock/Node/libuv/PCM/PipeWire tests plus built-code Python→SDK interop. Offline tests do not establish hardware compatibility, latency improvement, compositor presentation or audible playback. Packaging, commit, deployment and restart are excluded.
