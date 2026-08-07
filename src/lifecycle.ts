/**
 * Coalescing for app-lifecycle events.
 *
 * Measured on Android (2026-08-07): ONE foreground transition delivers two or three
 * resume signals, because `visibilitychange` and the Page Lifecycle `resume` event both
 * fire, and visibilitychange itself can repeat. Today nothing breaks — the sync
 * debounce collapses them into a single timer and the engine's `running` guard stops
 * repeat supersedes — but that is two accidental absorbers, not a guarantee. Auto-lock
 * (G3) will hook resume next, and it must not silently run three times.
 *
 * So the multiplier is removed at the source instead of relying on every consumer to
 * tolerate it. This lives in its own module, with no Obsidian import, so it is unit
 * testable — `main.ts` cannot be loaded under vitest.
 */

/** Two signals for one real transition arrive within a few ms; 300 ms is ample. */
export const RESUME_COALESCE_MS = 300;

export interface Coalescer {
  (): void;
  /** Testing seam: lets a test drive the clock without touching Date.now globally. */
  readonly lastFiredAt: number;
}

/**
 * Wrap `fn` so that calls closer together than `windowMs` collapse into one.
 *
 * Leading-edge, deliberately: a resume should act immediately and then ignore its own
 * echoes, not wait out a trailing window before doing anything.
 */
export function coalesce(
  fn: () => void,
  windowMs: number = RESUME_COALESCE_MS,
  now: () => number = Date.now
): Coalescer {
  let lastFiredAt = Number.NEGATIVE_INFINITY;
  const wrapped = () => {
    const t = now();
    if (t - lastFiredAt < windowMs) return;
    lastFiredAt = t;
    fn();
  };
  Object.defineProperty(wrapped, "lastFiredAt", { get: () => lastFiredAt });
  return wrapped as Coalescer;
}
