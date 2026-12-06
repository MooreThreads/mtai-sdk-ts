# Shared-texture timing logging — bounded implementation plan

Scope: missing diagnostic boundaries only; no deployment, restart, media policy,
protocol revision, client/server change or new trace recorder.

1. Record local-output acquisition-call and native compose-call timestamps through
   the renderer's existing opt-in `FrameTrace`. Join publication to renderer output
   using allocation + renderer frame + produced timestamp. This supplies the
   missing acquisition→FRAME identity boundary without changing media transport.
   Reuse existing default-window capture triggers once after ATTACHED and once
   for a different active nonempty turn; never retrigger per frame or change the
   recorder's capacities/windows. This makes the local path independent of RTC.
2. Add optional exception-isolated Electron diagnostic callbacks and opt-in preload
   `console.timeStamp` markers carrying existing publication identities. Record
   shared-texture delivery, copy/draw calls and healthy submission distinctly.
   These markers are evidence for later Chromium trace correlation, not proof of
   presentation. No GPU waits, retained media, diagnostic IPC or new recorder.
3. Test diagnostic identity/order and unchanged media outcomes with absent,
   recording and throwing observers through supported APIs. Preserve existing
   cancellation, retirement, pacing and paired audio tests.
4. Document exact clocks/endpoints, existing renderer capture-trigger requirement,
   opt-in activation and the unresolved compositor-frame/presentation association.
   Defer the separate CDP operator capture tool until a capture is requested.

Necessity: each item supplies an explicitly requested missing logging boundary or
verifies diagnostics cannot acquire media authority. No unrelated cleanup or
hardening. Source review: Astra plan (read-only); final SPEC then fresh QUALITY
required after the coherent slice and affected regressions are complete.
