import { describe, expect, it } from "vitest";
import { coalesce, RESUME_COALESCE_MS } from "../src/lifecycle";

/**
 * Measured on Android (2026-08-07): a single foreground transition delivered two or
 * three resume signals, because `visibilitychange` and the Page Lifecycle `resume`
 * event both fire. Nothing breaks today only because the sync debounce and the engine's
 * `running` guard each happen to absorb it. Auto-lock (G3) hooks resume next, so the
 * multiplier is removed at the source instead.
 */
describe("resume coalescing", () => {
  /** Controllable clock, so the test never depends on real timing. */
  function fakeClock(start = 1_000_000) {
    let t = start;
    return { now: () => t, advance: (ms: number) => (t += ms) };
  }

  it("collapses the 2-3 signals of one foreground transition into a single call", () => {
    const clock = fakeClock();
    let calls = 0;
    const onResume = coalesce(() => calls++, RESUME_COALESCE_MS, clock.now);

    // Exactly what the device produced: three events a few ms apart.
    onResume();
    clock.advance(1);
    onResume();
    clock.advance(44);
    onResume();

    expect(calls).toBe(1);
  });

  it("acts on the leading edge, not after a trailing delay", () => {
    const clock = fakeClock();
    let calls = 0;
    const onResume = coalesce(() => calls++, RESUME_COALESCE_MS, clock.now);

    onResume();

    // A resume must do its work immediately; waiting out a window before reacting
    // would delay every foreground sync by the coalescing period.
    expect(calls).toBe(1);
  });

  it("still fires for a genuinely separate transition after the window", () => {
    const clock = fakeClock();
    let calls = 0;
    const onResume = coalesce(() => calls++, RESUME_COALESCE_MS, clock.now);

    onResume();
    clock.advance(RESUME_COALESCE_MS + 1);
    onResume();

    // Coalescing must not swallow real app-switches: background, foreground, repeat.
    expect(calls).toBe(2);
  });

  it("keeps hide and resume independent of each other", () => {
    const clock = fakeClock();
    let resumes = 0;
    let hides = 0;
    const onResume = coalesce(() => resumes++, RESUME_COALESCE_MS, clock.now);
    const onHide = coalesce(() => hides++, RESUME_COALESCE_MS, clock.now);

    onResume();
    onHide();

    // Separate coalescers: a hide immediately after a resume is a real transition,
    // not an echo, and must not be swallowed by the resume's window.
    expect(resumes).toBe(1);
    expect(hides).toBe(1);
  });
});
