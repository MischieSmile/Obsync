import {
  VAULT_KEY_PATH,
  PassphraseCancelledError,
  encryptBytes,
  decryptBytes,
  type PassphraseSession,
  type VaultKey,
} from "./crypto";
import { explainRemoteError, type GitRepo } from "./git";
import { shortHash, type DebugLog } from "./log";
import { sha256Hex, type HashIndex } from "./hashIndex";
import { isProbablyBinary } from "./binary";
import { conflictFileName, mergeNote } from "./merge";
import { describeError } from "./redact";
import type { ObsyncSettings } from "./settings";
import type { RepoVisibility } from "./repoVisibility";

export const CIPHER_SUFFIX = ".gpg";

/** Everything the engine needs from the vault, so it can run without Obsidian in tests. */
export interface VaultIO {
  /** Every vault-relative path that could be synced. Filtering is the engine's job. */
  list(): Promise<string[]>;
  read(path: string): Promise<Uint8Array>;
  write(path: string, data: Uint8Array): Promise<void>;
  exists(path: string): Promise<boolean>;
  /** Move to Obsidian's .trash. Used instead of delete when trashOnRemoteDelete is on. */
  trash(path: string): Promise<void>;
  delete(path: string): Promise<void>;
}

export interface SyncEngineDeps {
  session: PassphraseSession;
  repo: GitRepo;
  index: HashIndex;
  vault: VaultIO;
  log: DebugLog;
  getSettings(): ObsyncSettings;
  notify(message: string): void;
  registerInterval(id: number): void;
  /** Optional: the status bar subscribes to this. */
  onStatus?(status: SyncStatus): void;
  /**
   * Ask GitHub whether the remote is publicly readable. Must never throw: everything it
   * cannot determine is "unknown", which pushes normally. See src/repoVisibility.ts.
   */
  checkRepoVisibility?(repoUrl: string, token: string): Promise<RepoVisibility>;
  /**
   * Warn that a PUBLIC repo exposes every note title and folder name, and return
   * whether the user accepts. Implementations persist the acceptance per URL.
   */
  confirmPublicRepo?(repoUrl: string): Promise<boolean>;
  /** Watchdog bound, overridable so tests don't wait minutes. See CYCLE_WATCHDOG_MS. */
  watchdogMs?: number;
  /**
   * How long an in-flight cycle must have gone WITHOUT PROGRESS, at the moment the app
   * resumes, to be treated as dead rather than merely slow. Not cycle age — see
   * CYCLE_STALL_MS. Overridable so a test can exercise resume-supersede independently
   * of the watchdog.
   */
  stallResumeMs?: number;
}

/**
 * How long a cycle may run before the watchdog declares it dead and reclaims the mutex.
 *
 * Time spent waiting for the passphrase modal is EXCLUDED (see withWatchdogPaused) —
 * that wait is unbounded by design and abandoning a cycle while the user is typing
 * would be a bug, not a safety net.
 */
export const CYCLE_WATCHDOG_MS = 5 * 60_000;

/**
 * How long a cycle may make NO PROGRESS before resume treats it as dead.
 *
 * Deliberately a stall bound, not an age bound. The old design superseded any cycle
 * older than 30 s, which was tuned for hangs but fired on health: measured on device,
 * three ordinary app-switches during an 86 s initial sync produced ZERO pushes, because
 * each resume killed a perfectly healthy cycle and the next one restarted from zero.
 *
 * The value only has to exceed the longest gap between heartbeats in a HEALTHY cycle.
 * Staging is chunked and beats between chunks (~4 s measured), so the real ceiling is
 * a slow network round trip; 45 s clears that comfortably while still being far shorter
 * than any real suspend, which is what makes a frozen cycle reap promptly on wake.
 */
export const CYCLE_STALL_MS = 45_000;

/**
 * Thrown at a checkpoint when the cycle running it has been superseded. It means "stop
 * touching shared state and unwind", never "the sync failed" — callers swallow it.
 */
export class CycleAbandonedError extends Error {
  constructor() {
    super("Sync cycle was abandoned");
    this.name = "CycleAbandonedError";
  }
}

/** An exclusive operation was asked for while a sync cycle held the mutex. */
export class EngineBusyError extends Error {
  constructor() {
    super("A sync is already running — try again in a moment.");
    this.name = "EngineBusyError";
  }
}

export interface SyncOutcome {
  changed: number;
  deleted: number;
  pulled: number;
  conflicts: string[];
  committed: boolean;
  pushed: boolean;
}

export type SyncReason =
  | "manual"
  | "debounce"
  | "interval"
  | "startup"
  | "quit"
  | "resume"
  | "background";

/** Drives the status bar. */
export type SyncStatus =
  | { kind: "idle" }
  | { kind: "syncing" }
  | { kind: "synced"; at: number; changed: number; deleted: number }
  | { kind: "error"; message: string }
  /** `pending` when edits are waiting for an unlock, so "locked" cannot imply "saved". */
  | { kind: "locked"; pending: boolean };

/**
 * The only reasons allowed to raise the passphrase modal. Everything else — the
 * debounce, the safety interval, the background push, the quit push — is plugin-driven
 * and must fail silently while locked rather than ambush the user with a dialog.
 */
const PROMPTING_REASONS: ReadonlySet<SyncReason> = new Set<SyncReason>(["manual", "startup", "resume"]);

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/**
 * Obsidian runs in a browser context, but the engine is unit-tested under vitest's
 * `node` environment where `window` does not exist. These keep the engine runnable in
 * both without the tests needing a DOM.
 */
function setTimer(fn: () => void, ms: number): number {
  const host: typeof globalThis = typeof window !== "undefined" ? window : globalThis;
  return host.setTimeout(fn, ms) as unknown as number;
}

function clearTimer(id: number): void {
  const host: typeof globalThis = typeof window !== "undefined" ? window : globalThis;
  host.clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
}

function setIntervalTimer(fn: () => void, ms: number): number {
  const host: typeof globalThis = typeof window !== "undefined" ? window : globalThis;
  return host.setInterval(fn, ms) as unknown as number;
}

function clearIntervalTimer(id: number): void {
  const host: typeof globalThis = typeof window !== "undefined" ? window : globalThis;
  host.clearInterval(id as unknown as ReturnType<typeof setInterval>);
}

/**
 * Owns scheduling + the sync cycle. ONE mutex: a cycle never overlaps another;
 * triggers during a run coalesce into one queued follow-up run.
 *
 * Cycle (see CLAUDE.md "How it works"):
 *  1. collect dirty paths; hash-check against index (skip unchanged)
 *  2. encrypt changed -> shadow repo working tree (path + ".gpg"); deletions too
 *  3. fetch; fast-forward or merge:
 *     - remote-changed only -> decrypt, but if local plaintext hash != index
 *       (user edited during pull) treat as conflict, never overwrite
 *     - both changed -> diff3(base, local, remote); fallback conflict file
 *     - remote deletion -> trash locally if trashOnRemoteDelete
 *  4. one commit: `sync <ISO> (<n> changed, <m> deleted) [<device>]`; push
 *  5. update hash index + base snapshots ONLY after successful push
 *
 * ## Suspend safety (mobile)
 *
 * A promise cannot be killed in JavaScript, so "release the mutex when a cycle hangs"
 * is only sound if the hung cycle can be stopped from mutating anything afterwards.
 * That is what `generation` is for. Every cycle captures the generation it started
 * with and calls `checkpoint()` before each mutating phase; bumping `generation`
 * fences the in-flight cycle, which then throws CycleAbandonedError at its next
 * checkpoint instead of writing. The mutex can therefore be handed to a fresh cycle
 * immediately, and "never two cycles at once" still holds for every mutation.
 *
 * The residual, stated honestly: an abandoned cycle may complete the ONE mutating
 * operation it is already awaiting before it reaches the next checkpoint. That is
 * recoverable by construction — see the invariants documented in CLAUDE.md.
 */
export class SyncEngine {
  private dirty = new Set<string>();
  private deleted = new Set<string>();
  /**
   * How much work the last COMPLETED cycle staged but did not publish — currently only
   * a push held by the public-repo warning.
   *
   * Deliberately separate from `dirty`, which is the watcher's hint and is cleared at
   * the end of every cycle whether or not anything reached the remote. Without this,
   * declining the warning left the status bar reading "synced just now" while the note
   * sat unpublished: the work was no longer dirty, so `hasPendingWork` said false.
   * Found on Android 2026-08-08; the same class as the G3 status fix, because the bar
   * answers "is everything published?", not "did a cycle run?".
   */
  private unpublishedCount = 0;
  private running = false;
  private queued = false;
  private debounceTimer: number | null = null;
  /** The safety-interval timer, kept so a settings change can cancel and re-arm it. */
  private intervalTimer: number | null = null;
  private status: SyncStatus = { kind: "idle" };

  /**
   * Bumped to fence a cycle. A cycle whose captured generation no longer matches has
   * been superseded and must not mutate the vault, the index or the shadow repo.
   */
  private generation = 0;
  private cycleStartedAt = 0;
  /**
   * When the running cycle last made observable progress. Supersession is keyed off
   * THIS, not cycle age: a healthy cycle beats continuously no matter how long it runs,
   * a frozen or hung one stops beating. See "Progress-aware supersession" in CLAUDE.md.
   */
  private lastProgressAt = 0;
  private watchdogTimer: number | null = null;
  /** Absolute wall-clock instant the current watchdog window expires. */
  private watchdogDeadlineAt: number | null = null;
  /** True while the cycle is parked on the passphrase modal, which is not a hang. */
  private awaitingPassphrase = false;

  /** Absolute wall-clock instant the vault auto-locks. null = auto-lock not armed. */
  /** Repo URL whose visibility was probed this session; one API call per URL. */
  private visibilityProbed: string | null = null;
  /** Repo URL whose public-repo warning was declined this session. */
  private publicRepoDeclined: string | null = null;
  private autoLockDeadlineAt: number | null = null;
  private autoLockTimer: number | null = null;
  /** Deadline expired while a cycle held the key; wipe as soon as that cycle settles. */
  private lockPending = false;

  constructor(private deps: SyncEngineDeps) {}

  private get watchdogMs(): number {
    return this.deps.watchdogMs ?? CYCLE_WATCHDOG_MS;
  }

  private get settings(): ObsyncSettings {
    return this.deps.getSettings();
  }

  currentStatus(): SyncStatus {
    return this.status;
  }

  private setStatus(status: SyncStatus) {
    this.status = status;
    this.deps.onStatus?.(status);
  }

  markDirty(path: string) {
    if (this.isSyncable(path)) {
      this.dirty.add(path);
      this.deleted.delete(path);
      this.noteVaultChange();
      this.scheduleDebounced();
    }
  }

  markDeleted(path: string) {
    if (this.isSyncable(path)) {
      this.deleted.add(path);
      this.dirty.delete(path);
      this.noteVaultChange();
      this.scheduleDebounced();
    }
  }

  /**
   * A vault file changed. This counts as USER activity for auto-lock only when no cycle
   * is running, because the engine writes to the vault itself while integrating remote
   * changes (applyRemoteContent, conflict files, trash) and those writes come back
   * through the same watcher. Counting them would let a machine that is merely syncing
   * on a schedule hold the vault unlocked forever — precisely what auto-lock is for.
   */
  private noteVaultChange() {
    if (!this.running) this.noteUserActivity();
  }

  startScheduler() {
    this.restartScheduler();
  }

  /**
   * (Re)arm the timers from the CURRENT settings. Call after any settings change.
   *
   * Measured on device 2026-08-07: the safety interval used to be registered once at
   * plugin load, so editing `intervalMinutes` did nothing until a restart — in BOTH
   * directions. A stale 2-minute timer kept firing after the setting had been set to 0
   * and coalesced a manual sync mid-test. A settings control that silently does
   * nothing is the same defect class as the old `autoLockMinutes`.
   *
   * Only timers are touched. A cycle already in flight is left strictly alone.
   */
  restartScheduler(): void {
    if (this.intervalTimer !== null) {
      clearIntervalTimer(this.intervalTimer);
      this.intervalTimer = null;
    }
    const mins = this.settings.intervalMinutes;
    if (mins > 0) {
      this.intervalTimer = setIntervalTimer(() => this.requestSync("interval"), mins * 60_000);
      // Still hand it to Obsidian so it is torn down on unload even if we miss it.
      this.deps.registerInterval(this.intervalTimer);
    }

    // A debounce already counting down should adopt the new delay rather than finish
    // on the old one, so "take effect immediately" is true for this field too.
    if (this.debounceTimer !== null) this.scheduleDebounced();
  }

  private scheduleDebounced(reason: SyncReason = "debounce") {
    if (this.debounceTimer !== null) clearTimer(this.debounceTimer);
    this.debounceTimer = setTimer(
      () => this.requestSync(reason),
      this.settings.debounceSeconds * 1000
    );
  }

  /**
   * Is anything still unpublished? This is the question the status bar asks, so it must
   * include work a cycle staged and then withheld, not only edits the watcher has seen.
   */
  hasPendingWork(): boolean {
    return this.dirty.size > 0 || this.deleted.size > 0 || this.unpublishedCount > 0;
  }

  /**
   * Work a BACKGROUND push could actually land. Held work does not qualify: the
   * public-repo warning re-asks only on a user-initiated sync, so a hide-triggered
   * cycle would re-encrypt the whole changed set and hold it again — real cost at
   * exactly the moment the WebView freezes, for a push that cannot complete.
   *
   * Split out from `hasPendingWork` when that widened to include held work, so the
   * status gained truth without `onAppHide` gaining pointless work.
   */
  private hasPublishableWork(): boolean {
    return this.dirty.size > 0 || this.deleted.size > 0;
  }

  async requestSync(reason: SyncReason): Promise<void> {
    // A manual sync is the user showing up: it re-bases the auto-lock window even if
    // the cycle then coalesces into a running one.
    if (reason === "manual") this.noteUserActivity();
    if (this.running) {
      this.queued = true;
      return;
    }
    const generation = ++this.generation;
    this.running = true;
    this.cycleStartedAt = Date.now();
    this.lastProgressAt = Date.now();
    this.armWatchdog();
    this.setStatus({ kind: "syncing" });
    try {
      const outcome = await this.runCycleAs(reason, generation);
      if (generation !== this.generation) return;
      // A cycle skipped because the vault is locked returns a normal empty outcome, so
      // it is indistinguishable here from a real sync. Reporting "synced" for it made
      // the status bar lie — observed on device 2026-08-07, "synced 1m ago" while
      // locked and nothing had synced. Ask the session, not the outcome.
      this.setStatus(
        this.isLocked()
          ? this.lockedStatus()
          : { kind: "synced", at: Date.now(), changed: outcome.changed, deleted: outcome.deleted }
      );
    } catch (e) {
      // An abandoned cycle already reported itself at abandon time; re-reporting here
      // would show the user a second, more confusing failure.
      if (e instanceof CycleAbandonedError || generation !== this.generation) return;
      // Dismissing the passphrase modal is a decision, not a fault. Stay locked and
      // stay quiet until the next prompting trigger; a Notice here would nag the user
      // every time they wave away the prompt on resume.
      if (e instanceof PassphraseCancelledError) {
        this.deps.log.event("cycle.cancelled-locked", { reason });
        this.setStatus(this.lockedStatus());
        return;
      }
      this.deps.log.failure("cycle.failed", e);
      const message = this.describe(e);
      this.setStatus({ kind: "error", message });
      this.deps.notify(`Obsync: sync failed — will retry. ${message}`);
    } finally {
      // Only the CURRENT cycle may release the mutex. A superseded cycle settling late
      // must not clear the flag out from under the fresh cycle that replaced it.
      if (generation === this.generation) {
        this.clearWatchdog();
        this.running = false;
        // The key is no longer in use, so an auto-lock deferred mid-cycle can land.
        this.onCycleSettled();
        if (this.queued) {
          this.queued = false;
          void this.requestSync("debounce");
        }
      }
    }
  }

  // ----------------------------------------------------------------- auto-lock

  private get autoLockMs(): number {
    const minutes = this.settings.autoLockMinutes;
    return minutes > 0 ? minutes * 60_000 : 0;
  }

  /** Is the vault currently locked (no master key in memory)? */
  isLocked(): boolean {
    return !this.deps.session.isUnlocked();
  }

  /**
   * The locked status, carrying whether edits are waiting. "Locked" alone would read as
   * a resting state; if there is unsynced work the user needs to know it is still
   * pending on an unlock, not saved.
   */
  private lockedStatus(): SyncStatus {
    return { kind: "locked", pending: this.hasPendingWork() };
  }

  /**
   * Manual `Obsync: Lock`. Deliberately the same path as auto-lock, including the
   * mid-cycle deferral — an explicit lock should not be able to break a running sync.
   */
  lock(): void {
    if (this.isLocked()) {
      this.setStatus(this.lockedStatus());
      return;
    }
    this.lockIfIdle("manual");
  }

  /**
   * Re-base the auto-lock deadline. Call ONLY for genuine user activity: a vault edit
   * made while no cycle is running, a manual Sync now, or the user actually typing the
   * passphrase. Plugin-driven work must never extend the window.
   */
  noteUserActivity(): void {
    if (!(this.autoLockMs > 0)) {
      // Setting turned off (or never on): drop any armed deadline.
      this.clearAutoLockTimer();
      this.autoLockDeadlineAt = null;
      return;
    }
    if (this.isLocked()) return; // nothing to protect yet
    this.armAutoLock();
  }

  /**
   * Apply a change to `autoLockMinutes` immediately: arm it, re-base it, or disarm it.
   *
   * Distinct from `noteUserActivity` at the call site even though the body it needs is
   * identical, because "the user changed a setting" is not "the user edited a note" and
   * a future reader must not collapse the two.
   *
   * Found by the desktop acceptance run of 2026-08-08: `restartScheduler` re-arms the
   * interval and the debounce, but nothing armed the auto-lock deadline, which is set
   * ONLY by `noteUserActivity`. So turning auto-lock on and walking away without
   * touching anything left the vault unlocked indefinitely — watched for six minutes —
   * which is precisely the situation the setting exists for. Second instance of the
   * read-once defect class after the safety interval; see the settings-liveness table
   * in CLAUDE.md for the sweep that followed.
   */
  applyAutoLockSetting(): void {
    // Turning it OFF must clear an armed deadline even while locked, which is why the
    // disable branch inside noteUserActivity runs before its isLocked guard.
    this.noteUserActivity();
  }

  private armAutoLock() {
    this.clearAutoLockTimer();
    const ms = this.autoLockMs;
    if (!(ms > 0)) {
      this.autoLockDeadlineAt = null;
      return;
    }
    this.autoLockDeadlineAt = Date.now() + ms;
    this.scheduleAutoLockTick(ms);
  }

  private scheduleAutoLockTick(delayMs: number) {
    this.autoLockTimer = setTimer(() => this.onAutoLockTick(), Math.max(1, delayMs));
  }

  /**
   * Same wall-clock discipline as the watchdog, for the same measured reason: a frozen
   * WebView stops advancing `setTimeout`, so a fired timer does not prove the window
   * elapsed. Consult the clock; if the deadline is still ahead, re-arm for exactly the
   * remainder. The deadline is fixed, so successive re-arms strictly shrink and this
   * converges.
   */
  private onAutoLockTick() {
    this.autoLockTimer = null;
    if (this.autoLockDeadlineAt === null) return;

    const remainingMs = this.autoLockDeadlineAt - Date.now();
    if (remainingMs > 0) {
      this.deps.log.event("autolock.rearm", { remainingMs: Math.round(remainingMs) });
      this.scheduleAutoLockTick(remainingMs);
      return;
    }
    this.lockIfIdle("idle");
  }

  /** The second, independent check: has the deadline already passed on the wall clock? */
  private autoLockElapsed(): boolean {
    return this.autoLockDeadlineAt !== null && Date.now() >= this.autoLockDeadlineAt;
  }

  /**
   * Lock now, unless a cycle is holding the key — wiping it mid-cycle would fail the
   * run and could leave the shadow tree half-staged. The fencing generation gives a
   * natural settle signal, so defer to it.
   */
  private lockIfIdle(why: string): void {
    if (this.isLocked()) {
      this.autoLockDeadlineAt = null;
      return;
    }
    if (this.running) {
      this.lockPending = true;
      this.deps.log.event("autolock.deferred", { why });
      return;
    }
    this.applyLock(why);
  }

  private applyLock(why: string): void {
    this.clearAutoLockTimer();
    this.autoLockDeadlineAt = null;
    this.lockPending = false;
    // The SAME wipe path as the `Obsync: Lock` command: zeroes the master key and drops
    // it. The passphrase itself is never retained anywhere, so this is the whole wipe.
    this.deps.session.lock();
    this.deps.log.event("autolock.locked", { why });
    this.setStatus(this.lockedStatus());
  }

  /** Called whenever a cycle stops holding the key, however it ended. */
  private onCycleSettled(): void {
    if (this.lockPending) this.applyLock("deferred-until-cycle-settled");
  }

  private clearAutoLockTimer() {
    if (this.autoLockTimer !== null) {
      clearTimer(this.autoLockTimer);
      this.autoLockTimer = null;
    }
  }

  // ------------------------------------------------------------------ watchdog

  /**
   * Start a fresh watchdog window. The deadline is an ABSOLUTE wall-clock instant, not
   * a duration, because a fired timer does not prove the duration actually elapsed —
   * see onWatchdogTick.
   *
   * Note the deadline is re-based (not merely paused) after a passphrase wait, which is
   * what keeps that unbounded wait excluded from the bound.
   */
  private armWatchdog() {
    this.clearWatchdog();
    if (!(this.watchdogMs > 0)) return;
    this.watchdogDeadlineAt = Date.now() + this.watchdogMs;
    this.scheduleWatchdogTick(this.watchdogMs);
  }

  private scheduleWatchdogTick(delayMs: number) {
    this.watchdogTimer = setTimer(() => this.onWatchdogTick(), Math.max(1, delayMs));
  }

  /**
   * Measured on Android: the WebView is frozen while suspended, so `setTimeout` stops
   * advancing. A cycle ran 337 s against a 300 s watchdog and this never fired. The
   * inverse is just as possible — a timer that fires having advanced less wall time
   * than it claims. So never trust the timer alone: consult the clock, and if the
   * deadline is genuinely in the future, re-arm for exactly the remainder.
   */
  private onWatchdogTick() {
    this.watchdogTimer = null;
    // Parked on the passphrase modal is a legitimate unbounded wait, not a hang.
    if (this.awaitingPassphrase) {
      this.armWatchdog();
      return;
    }
    if (this.watchdogDeadlineAt === null) return;

    const remainingMs = this.watchdogDeadlineAt - Date.now();
    if (remainingMs > 0) {
      // Re-arming always shortens the wait (the deadline is fixed), so this converges:
      // it cannot loop indefinitely without the clock reaching the deadline.
      this.deps.log.event("watchdog.rearm", { remainingMs: Math.round(remainingMs) });
      this.scheduleWatchdogTick(remainingMs);
      return;
    }
    this.abandonCycle("watchdog");
  }

  private clearWatchdog() {
    if (this.watchdogTimer !== null) {
      clearTimer(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.watchdogDeadlineAt = null;
  }

  /** Run `fn` with the watchdog disarmed, for waits that are legitimately unbounded. */
  /**
   * May this cycle publish to the configured remote?
   *
   * Only ever false for one reason: the repository is PUBLIC, the user has not
   * acknowledged that for this URL, and they declined the warning. Filenames are
   * plaintext and mirrored 1:1, so a public repo publishes every note title and folder
   * name; contents stay encrypted, which makes this a metadata leak worth one dialog
   * rather than something to forbid. Public-with-informed-consent is legitimate.
   *
   * **Fails open at every step.** An unknown visibility — non-GitHub host, offline, rate
   * limited, or a token scoped to Contents-only that cannot read repo metadata — pushes
   * normally and says nothing. A token that can push but not introspect the repository
   * is a perfectly good configuration and must never be broken by a warning system.
   *
   * Probed at most once per session per URL, and only when there is something to push.
   */
  private async mayPublishTo(reason: SyncReason): Promise<boolean> {
    const { repoUrl, authToken, acknowledgedPublicRepos } = this.settings;
    if (!repoUrl || acknowledgedPublicRepos.includes(repoUrl)) return true;

    const confirm = this.deps.confirmPublicRepo;
    const probe = this.deps.checkRepoVisibility;
    if (!confirm || !probe) return true; // not wired (tests, headless) — never block

    if (this.publicRepoDeclined === repoUrl) {
      // Already said no this session. Re-ask only when the user asked for a sync; a
      // background cycle must not pop a dialog, exactly as with a locked vault.
      if (!PROMPTING_REASONS.has(reason)) return false;
    } else if (this.visibilityProbed === repoUrl) {
      return true; // probed earlier this session and it was not a public repo
    }

    if (this.visibilityProbed !== repoUrl) {
      const visibility = await probe(repoUrl, authToken);
      this.visibilityProbed = repoUrl;
      this.deps.log.event("repo.visibility", { visibility });
      if (visibility !== "public") return true;
    }

    // The dialog wait is unbounded by design, like the passphrase modal, so it must not
    // count against the watchdog.
    const accepted = await this.withWatchdogPaused(() => confirm(repoUrl));
    if (accepted) {
      this.publicRepoDeclined = null;
      return true;
    }
    this.publicRepoDeclined = repoUrl;
    this.deps.notify("Obsync: not syncing to a public repository until you confirm.");
    return false;
  }

  private async withWatchdogPaused<T>(fn: () => Promise<T>): Promise<T> {
    this.awaitingPassphrase = true;
    this.clearWatchdog();
    try {
      return await fn();
    } finally {
      this.awaitingPassphrase = false;
      if (this.running) this.armWatchdog();
    }
  }

  /**
   * Fence the in-flight cycle and reclaim the mutex. The cycle itself is NOT killed —
   * it cannot be — but its next checkpoint throws, so it stops mutating shared state.
   */
  private abandonCycle(why: string): boolean {
    if (!this.running) return false;
    const ranForMs = Date.now() - this.cycleStartedAt;
    this.generation++;
    this.running = false;
    this.queued = false;
    this.clearWatchdog();
    this.deps.log.event("cycle.abandoned", { why, ranForMs, stalledForMs: this.stalledForMs() });
    this.setStatus({
      kind: "error",
      message: "A sync cycle stopped responding and was abandoned. The next sync starts fresh.",
    });
    // Superseded counts as settled: the fenced cycle will not touch the key again, so
    // an auto-lock that was deferred while it ran can now land.
    this.onCycleSettled();
    return true;
  }

  /**
   * Throw if this cycle has been superseded. Call BEFORE any mutation.
   *
   * Doubles as the progress heartbeat: reaching a checkpoint IS evidence of progress,
   * which is what makes "no checkpoint in N seconds" a usable liveness signal.
   */
  private checkpoint(generation: number): void {
    if (generation !== this.generation) throw new CycleAbandonedError();
    this.lastProgressAt = Date.now();
  }

  /** Progress from inside a long opaque operation (e.g. a staging chunk). */
  private beat(): void {
    this.lastProgressAt = Date.now();
  }

  /** How long the running cycle has gone without making progress. */
  private stalledForMs(): number {
    return Date.now() - this.lastProgressAt;
  }

  // ---------------------------------------------------------------- lifecycle

  /**
   * The app came back to the foreground.
   *
   * Obsidian's API exposes no resume event (it has `workspace.on('quit')` and nothing
   * for foreground/background), so main.ts drives this from DOM visibility events.
   */
  onAppResume(): void {
    // AUTO-LOCK FIRST, before anything can schedule work that would touch the key.
    // A phone that slept for two hours must come back locked at the instant it wakes,
    // and the auto-lock timer cannot be trusted to have fired — it was frozen with the
    // page (measured: a 300 s watchdog did not fire across a 337 s suspend). This
    // wall-clock check is the independent second mechanism.
    if (this.autoLockElapsed()) this.lockIfIdle("idle-across-suspend");

    // A cycle still "running" across a suspend is the wedge case measured on Android:
    // it holds the mutex and may never settle because its socket died while frozen.
    //
    // TWO independent reasons to reap it, both evaluated here against the WALL CLOCK.
    // The watchdog check is duplicated rather than delegated on purpose: its timer may
    // have been frozen along with the page, so on wake it cannot be assumed to have
    // fired. This is what makes the watchdog and the resume path genuinely independent
    // mechanisms rather than one mechanism with a second name.
    if (this.running && !this.awaitingPassphrase) {
      const stalledForMs = this.stalledForMs();
      if (this.watchdogMs > 0 && stalledForMs >= this.watchdogMs) {
        this.deps.log.event("resume.watchdog-elapsed", { stalledForMs });
        this.abandonCycle("watchdog");
      } else if (stalledForMs >= this.stallOnResumeMs()) {
        this.deps.log.event("resume.superseded-stalled-cycle", { stalledForMs });
        this.abandonCycle("stalled-across-suspend");
      }
      // Otherwise the cycle is alive and making progress. Leave it alone however long
      // it has been running — that is the whole point of the change.
    }
    this.deps.log.event("app.resume", { pending: this.hasPendingWork() });
    // Through the scheduler, not straight into a cycle: flicking between apps must not
    // fire a sync per switch, and the debounce is exactly that rule.
    this.scheduleDebounced("resume");
  }

  /**
   * The app went to the background. Best-effort push of pending work; must be safe to
   * fail, because on mobile the process may be frozen mid-flight.
   */
  onAppHide(): void {
    if (this.debounceTimer !== null) {
      clearTimer(this.debounceTimer);
      this.debounceTimer = null;
    }
    // Only start a cycle when there is something a background push could land. Starting
    // one on every app switch would add hang exposure at exactly the moment the WebView
    // freezes, and held work cannot be published without the user present anyway.
    if (this.running || !this.hasPublishableWork()) return;
    this.deps.log.event("app.hide", { pending: true });
    void this.requestSync("background").catch(() => {
      // The next-launch push of leftovers is the real guarantee. Verified on Android.
    });
  }

  /**
   * The page is being frozen by the browser. **Bookkeeping only — never start work.**
   *
   * Chromium fires `freeze` roughly a minute after a page is hidden, as execution is
   * about to stop. Wiring it to the background push (as this once did) started a
   * network request at the exact moment the page stopped running: observed on device
   * 2026-08-07, the resulting cycle stalled until the next resume and had to be
   * superseded. `visibilitychange` already fires much earlier and remains the push
   * trigger; this is kept purely because it is a useful marker in the log.
   */
  onAppFreeze(): void {
    this.deps.log.event("app.freeze", { pending: this.hasPendingWork() });
  }

  /** No progress for this long, at resume, means dead rather than slow. */
  private stallOnResumeMs(): number {
    return this.deps.stallResumeMs ?? CYCLE_STALL_MS;
  }

  async startupSync(): Promise<void> {
    await this.deps.repo.ensureCloned();
    await this.deps.index.load();
    await this.requestSync("startup");
  }

  /**
   * The cycle. Nothing is recorded as synced until the push succeeds, so an
   * interrupted run re-does its work next time rather than losing it.
   */
  async runCycle(reason: SyncReason = "manual"): Promise<SyncOutcome> {
    // Direct calls (tests, and any future caller that wants to bypass the mutex) adopt
    // the CURRENT generation rather than allocating one, so they cannot accidentally
    // fence a cycle that requestSync is running and strand its mutex.
    return this.runCycleAs(reason, this.generation);
  }

  private async runCycleAs(reason: SyncReason, generation: number): Promise<SyncOutcome> {
    const { repo, index, session } = this.deps;
    const outcome: SyncOutcome = {
      changed: 0,
      deleted: 0,
      pulled: 0,
      conflicts: [],
      committed: false,
      pushed: false,
    };

    const log = this.deps.log;
    if (!this.settings.repoUrl) {
      if (reason === "manual") this.deps.notify("Obsync: set a repository URL in settings first.");
      return outcome;
    }

    // Locked, and this cycle has no business raising a modal. Bail out BEFORE the fetch
    // so a locked idle device does no work and, above all, says nothing: the debounce
    // and the 5-minute interval would otherwise turn auto-lock into a prompt generator.
    // Editing still accumulates dirty state normally; it syncs on the next unlock.
    if (this.isLocked() && !PROMPTING_REASONS.has(reason)) {
      log.event("cycle.skipped-locked", { reason });
      return outcome;
    }

    // A manual sync can be the very first thing that runs, so never assume startupSync
    // already loaded the index — an empty index makes every note look changed.
    await index.ensureLoaded();
    // Heads at cycle START, before anything moves them. During the livelock session a
    // local commit existed that the remote had never seen, and its origin could not be
    // reconstructed after the fact — the suspected but unproven source is the
    // documented abandoned-commitAll residual, where a superseded cycle still completes
    // the commit it was already inside. Logging both heads up front makes the next
    // occurrence attributable instead of a mystery.
    // OIDs are safe to log: they are content hashes, not secrets. Tokens never are.
    log.event("cycle.start", {
      reason,
      device: this.settings.deviceName,
      indexed: index.paths().length,
      local: shortHash(await repo.headOid()),
      remoteTracked: shortHash(await repo.remoteTrackingOid()),
    });

    // Fetch BEFORE unlocking. The wrapped key lives in the remote tip, and a device
    // joining an existing vault has none locally yet — unlocking first would find no
    // blob, fall into "create" mode, and mint a SECOND master key nobody else has.
    await repo.ensureCloned();
    const { remoteOid } = await repo.fetchRemote();
    log.event("cycle.fetched", { branch: await repo.branchName(), remote: shortHash(remoteOid) });

    this.checkpoint(generation);

    // Only now can the passphrase be checked, by unwrapping the real key blob, still
    // BEFORE any decrypted bytes can reach the vault. The modal wait is unbounded by
    // design, so the watchdog must not count it.
    // Only a real unlock counts as activity. `ensureUnlocked` returns instantly when
    // the key is already held, and treating that as user activity would re-base the
    // auto-lock deadline on every scheduled cycle — the vault would never lock.
    const wasLocked = this.isLocked();
    const vaultKey = await this.withWatchdogPaused(() => session.ensureUnlocked());
    if (wasLocked) this.noteUserActivity();
    const localHead = await repo.headOid();
    log.event("cycle.unlocked", { local: shortHash(localHead) });

    this.checkpoint(generation);

    if (remoteOid && remoteOid !== localHead) {
      const applied = await this.integrateRemote(localHead, remoteOid, vaultKey, outcome, generation);
      outcome.pulled = applied;
    }

    this.checkpoint(generation);

    // Encrypt local work AFTER integrating, so merged content is what gets committed.
    const { changed, deleted } = await this.stageLocalChanges(vaultKey, outcome, generation);
    outcome.changed = changed.length;
    outcome.deleted = deleted.length;

    const message = `sync ${new Date().toISOString()} (${changed.length} changed, ${deleted.length} deleted) [${
      this.settings.deviceName || "device"
    }]`;
    this.checkpoint(generation);

    // Scope staging to what this cycle actually touched. The hash index already knows
    // the exact changed set, so making git re-walk and re-hash the whole working tree
    // was pure waste — measured at the dominant cost of a 300-note cycle.
    // `.vault-key.gpg` is always included: it is written through vaultKeyStore, outside
    // the note set, and omitting it would leave a first sync with no key blob.
    const stagePaths = [
      VAULT_KEY_PATH,
      ...changed.map((c) => c.path + CIPHER_SUFFIX),
      ...deleted.map((p) => p + CIPHER_SUFFIX),
    ];
    const commitOid = await repo.commitAll(message, stagePaths);
    outcome.committed = commitOid !== null;
    const stats = repo.lastCommitStats;
    log.event("cycle.commit", {
      commit: shortHash(commitOid),
      changed: changed.length,
      deleted: deleted.length,
      ...(stats
        ? {
            scanned: stats.scanned,
            staged: stats.staged,
            walkMs: stats.walkMs,
            stageMs: stats.stageMs,
            commitMs: stats.commitMs,
          }
        : {}),
    });

    if (commitOid !== null) {
      this.checkpoint(generation);
      if (await this.mayPublishTo(reason)) {
        await repo.push();
        outcome.pushed = true;
        log.event("cycle.pushed", { commit: shortHash(commitOid) });
      } else {
        // Declined the public-repo warning. The commit stays local and the index is NOT
        // advanced below, so nothing is recorded as synced and the next cycle retries.
        log.event("cycle.push-held-public-repo");
      }
    } else {
      // Nothing staged. Expected when the cycle found no local work; suspicious
      // otherwise, which is what the uncommitted branch below reports.
      log.event("cycle.nothing-to-push");
    }

    // Step 5: only now is it safe to claim these are synced.
    //
    // A fenced cycle must NOT run this block even though its push may have succeeded.
    // Writing "synced" markers now would be writing STALE ones: a fresh cycle has
    // taken over and may already have changed these notes, and recording them as
    // synced would make the next cycle skip real work — a note that silently stops
    // syncing. Skipping instead costs a redundant re-encrypt and one extra commit of
    // identical content next cycle, which converges. Cheap wrong vs. quiet wrong.
    this.checkpoint(generation);

    // Claim only what a commit actually captured.
    //
    // Marking a note synced when its ciphertext never reached a commit is how a single
    // missed stage becomes PERMANENT loss: the next cycle sees the note as unchanged,
    // so it never retries, and when the remote next changes that note the merge reads
    // base == local, resolves remote-wins, and overwrites the local version with no
    // conflict file and no trash copy. Observed end to end on 2026-08-07 — see the
    // scoped-staging note in git.ts for the stat shortcut that caused the miss.
    //
    // Leaving the index untouched instead costs one redundant re-encrypt and commit on
    // the next cycle, and converges. Cheap wrong vs. quiet wrong, same trade as the
    // fencing rule above.
    // The test is PUBLISHED, not merely committed: a commit that never left this device
    // is not synced, and saying otherwise is the same wrong claim as above. A push held
    // by the public-repo warning lands here, and its local commit is simply built on
    // next cycle — the identical converge-by-redundant-work trade as a fenced cycle.
    if (outcome.pushed) {
      for (const { path, plaintext } of changed) await index.setSynced(path, plaintext);
      for (const path of deleted) await index.remove(path);
      await index.save();
    } else if (changed.length > 0 || deleted.length > 0) {
      log.event(commitOid !== null ? "cycle.unpublished" : "cycle.uncommitted", {
        changed: changed.length,
        deleted: deleted.length,
      });
    }

    // Whatever this cycle did NOT publish is still pending, even though `dirty` is
    // cleared just below. Recomputed on every completed cycle rather than accumulated,
    // so reverting an edit — which makes the work simply stop existing — clears it too.
    // A pushed cycle published everything it staged, hence zero.
    this.unpublishedCount = outcome.pushed ? 0 : changed.length + deleted.length;

    // Cleared either way. These are the watcher's hints, not the record of what is
    // synced; the full-vault scan re-derives both sets from the index next cycle, so a
    // retry does not depend on them surviving.
    this.dirty.clear();
    this.deleted.clear();
    log.event("cycle.done", {
      changed: outcome.changed,
      deleted: outcome.deleted,
      pulled: outcome.pulled,
      conflicts: outcome.conflicts.length,
      pushed: outcome.pushed,
    });

    if (outcome.conflicts.length > 0) {
      this.deps.notify(
        `Obsync: ${outcome.conflicts.length} note(s) had conflicting edits — both versions kept.`
      );
    }
    if (reason === "manual") {
      this.deps.notify(
        outcome.committed
          ? `Obsync: synced (${outcome.changed} changed, ${outcome.deleted} deleted).`
          : "Obsync: already up to date."
      );
    }
    return outcome;
  }

  /**
   * Bring remote work into the vault. Returns how many notes were updated.
   *
   * Fast-forward when we have nothing of our own; otherwise reconcile each remote
   * change against the base snapshot and reset onto the remote tip. Resetting is
   * safe because the vault, not git history, is the source of truth for our side:
   * stageLocalChanges re-encrypts everything that differs from the index afterwards.
   */
  private async integrateRemote(
    localHead: string | null,
    remoteOid: string,
    vaultKey: VaultKey,
    outcome: SyncOutcome,
    generation: number
  ): Promise<number> {
    const { repo, index } = this.deps;

    const log = this.deps.log;
    const base = localHead ? await repo.findMergeBase(localHead, remoteOid) : null;

    // Was the remote's history REWRITTEN out from under us (compact history, or a
    // future rekey)? Decided structurally, never by matching an error string:
    //   - we have local commits (a fresh device has none, and that is not a rewrite);
    //   - and we share NO common ancestor with the remote tip at all.
    // That distinguishes it from ordinary divergence, which always HAS a merge base and
    // is handled by converge-then-push, and from an empty remote, which has no
    // remoteOid and so never reaches this function.
    const rewritten = localHead !== null && base === null;
    if (rewritten) {
      log.event("remote.rewritten", { local: shortHash(localHead), remote: shortHash(remoteOid) });
    }

    const changes = await repo.diffTrees(base, remoteOid);
    let applied = 0;
    // The commit author IS the remote device name, so a conflict file can name the
    // device its contents actually came from rather than this one.
    const remoteDevice = (await repo.commitAuthorName(remoteOid)) ?? "another device";
    log.event("remote.changes", { base: shortHash(base), count: changes.length });

    for (const change of changes) {
      // Per-note, because this loop writes into the VAULT. A fenced cycle must stop
      // here rather than keep applying remote content behind a fresh cycle's back.
      this.checkpoint(generation);

      const notePath = toNotePath(change.path);
      if (!notePath || !this.isSyncable(notePath)) continue;

      if (change.type === "delete") {
        const removed = await this.applyRemoteDeletion(notePath);
        log.event("remote.delete", { path: notePath, applied: removed });
        if (removed) applied++;
        continue;
      }

      const blob = await repo.readBlobIfPresent(change.path, remoteOid);
      if (!blob) continue;
      // A decryption failure here must not reach the vault; let it propagate so the
      // cycle aborts before writing anything further.
      const remoteBytes = await decryptBytes(blob, vaultKey);

      if (await this.applyRemoteContent(notePath, remoteBytes, remoteDevice, outcome)) applied++;
    }

    // Converge onto the remote tip. Our content is preserved in the vault and will be
    // re-encrypted into the new working tree by stageLocalChanges.
    this.checkpoint(generation);
    await repo.resetTo(remoteOid);
    if (rewritten) await this.reclaimNotesMissingFromRewrite(remoteOid);
    await index.save();
    log.event("remote.converged", { onto: shortHash(remoteOid), applied });
    return applied;
  }

  /**
   * After adopting a rewritten history, re-stage any note the new remote tree does not
   * contain.
   *
   * Without this such a note is stranded: the hash index still calls it synced, so
   * stageLocalChanges skips it, yet the shadow tree no longer holds its blob — so it
   * silently stops syncing while still sitting in the vault. Dropping the index entry
   * makes the next staging pass treat it as changed and push it back.
   *
   * This can RESURRECT a note that another device deleted just before compacting: the
   * history that proved the deletion is exactly what the squash destroyed, so we cannot
   * tell "deleted" from "never arrived". Resurrecting is the deliberate choice — a
   * note that comes back can be deleted again, whereas one silently dropped is gone.
   * Sync must never destroy notes (CLAUDE.md).
   */
  private async reclaimNotesMissingFromRewrite(remoteOid: string): Promise<void> {
    const { repo, index } = this.deps;
    const inRemote = new Set(await repo.listTrackedFiles(remoteOid));

    let reclaimed = 0;
    for (const path of index.paths()) {
      // An excluded note is legitimately absent from the remote tree — it is untracked,
      // not stranded. Reclaiming it would drop the frozen index entry that exists
      // precisely to be the baseline when the folder is un-excluded.
      if (!this.isSyncable(path)) continue;
      if (inRemote.has(path + CIPHER_SUFFIX)) continue;
      await index.remove(path);
      reclaimed++;
    }
    if (reclaimed > 0) this.deps.log.event("remote.rewritten-reclaimed", { notes: reclaimed });
  }

  /**
   * Write remote content into the vault, merging when we've also changed the note.
   *
   * ## Content taken verbatim from the remote is recorded as SYNCED
   *
   * `new-locally` and `remote-wins` copy the remote's bytes into the vault unchanged.
   * That is not local work, and the hash index has to say so, because the very next
   * thing this cycle does is scan the vault and treat anything the index does not
   * recognise as a local edit to encrypt and push.
   *
   * Without this, every pull is followed by re-encrypting and pushing back the exact
   * content that just arrived — same plaintext, fresh ciphertext (encryption is
   * non-deterministic), one extra commit. Measured on 2026-08-08: A pushed a new note,
   * B pulled it and immediately committed and pushed it again. At scale that means a
   * device joining an N-note vault re-uploads all N right after downloading them,
   * which is the initial-sync cost the staging work in git.ts set out to remove.
   *
   * `merged` and `conflict` deliberately do NOT record a synced marker: in both cases
   * the vault now holds something the remote does not have — a merge result, or the
   * local side of a conflict plus a new conflict file — and that genuinely must be
   * encrypted and pushed.
   *
   * This cannot strand a note. A path only reaches here because it appeared in the
   * remote tree this cycle converges onto, so the shadow repo holds a blob for it; and
   * the rewrite path drops index entries for notes absent from the new tree before
   * reclaiming them, which is unaffected by anything written here.
   */
  private async applyRemoteContent(
    notePath: string,
    remoteBytes: Uint8Array,
    remoteDevice: string,
    outcome: SyncOutcome
  ): Promise<boolean> {
    const { vault, index } = this.deps;

    if (!(await vault.exists(notePath))) {
      await vault.write(notePath, remoteBytes);
      // Came FROM the remote, so it is not local work — see the doc comment above.
      await index.setSynced(notePath, remoteBytes);
      this.deps.log.event("remote.apply", { path: notePath, decision: "new-locally" });
      return true;
    }

    const localBytes = await vault.read(notePath);
    if (!(await index.hasChanged(notePath, localBytes))) {
      // We haven't touched it since the last sync — the remote wins outright.
      await vault.write(notePath, remoteBytes);
      await index.setSynced(notePath, remoteBytes);
      this.deps.log.event("remote.apply", { path: notePath, decision: "remote-wins" });
      return true;
    }

    if (sameBytes(localBytes, remoteBytes)) {
      // Byte-identical to the remote IS synced, and the index has to say so. Without
      // this the note stayed unrecorded, the next full-vault scan reported it changed,
      // and it was re-encrypted, re-committed and pushed even though the remote already
      // held identical bytes. Reachable whenever `hasChanged` is true while the bytes
      // match: a cold index on a joining or recovering device, a note edited back to
      // the remote's content, or the redundant-work tail the fencing rules accept.
      // Observed on Android 2026-08-08 — a cold index re-encrypted and re-pushed all
      // 305 notes that had just come back `identical`.
      //
      // Safe for exactly the reason `new-locally` and `remote-wins` are: these bytes
      // are already on the remote, at the tip this cycle is converging onto. Still
      // returns false — nothing was applied to the VAULT, which is what the caller
      // counts. Persisted by the `index.save()` after the loop.
      await index.setSynced(notePath, localBytes);
      this.deps.log.event("remote.apply", { path: notePath, decision: "identical" });
      return false;
    }

    // Both sides changed. Merge at the plaintext level; never write conflict markers.
    //
    // Read the base as BYTES, not as a decoded string: a text merge is only safe when
    // all three sides survive a UTF-8 round trip, and deciding that requires the raw
    // bytes. Anything binary skips diff3 entirely and takes the conflict-file path,
    // which copies bytes verbatim. See src/binary.ts for why — a PNG merged as text is
    // not merely nonsense, it is silently rewritten into bytes matching neither side.
    const baseBytes = await index.readBaseBytes(notePath);
    const binary =
      isProbablyBinary(localBytes, notePath) ||
      isProbablyBinary(remoteBytes, notePath) ||
      (baseBytes !== null && isProbablyBinary(baseBytes, notePath));

    if (baseBytes !== null && !binary) {
      const merged = mergeNote(
        decoder.decode(baseBytes),
        decoder.decode(localBytes),
        decoder.decode(remoteBytes)
      );
      if (merged.ok) {
        await vault.write(notePath, encoder.encode(merged.merged));
        this.deps.log.event("remote.apply", { path: notePath, decision: "merged" });
        return true;
      }
    }
    this.deps.log.event("remote.apply", {
      path: notePath,
      decision: "conflict",
      reason: binary ? "binary" : baseBytes === null ? "no-base-snapshot" : "overlapping-edits",
    });

    // No usable ancestor, or a genuine overlap: keep local, park remote alongside it.
    await this.writeConflictFile(notePath, remoteBytes, remoteDevice, outcome);
    return true;
  }

  private async writeConflictFile(
    notePath: string,
    remoteBytes: Uint8Array,
    remoteDevice: string,
    outcome: SyncOutcome
  ): Promise<void> {
    // The file holds the REMOTE version, so it must be named after the device that
    // produced it. Naming it after this device says the opposite of the truth.
    const device = remoteDevice || "another device";
    let target = conflictFileName(notePath, device, new Date());
    // Never clobber an earlier conflict file.
    for (let n = 2; await this.deps.vault.exists(target); n++) {
      target = conflictFileName(notePath, `${device} ${n}`, new Date());
    }
    await this.deps.vault.write(target, remoteBytes);
    outcome.conflicts.push(notePath);
  }

  /** Remote deleted a note. Trash rather than delete unless configured otherwise. */
  private async applyRemoteDeletion(notePath: string): Promise<boolean> {
    const { vault, index } = this.deps;
    if (!(await vault.exists(notePath))) {
      await index.remove(notePath);
      return false;
    }

    const localBytes = await vault.read(notePath);
    if (await index.hasChanged(notePath, localBytes)) {
      // Edited here, deleted there. Keep our copy — a sync bug must never destroy a
      // note — and let the next cycle push it back as a re-creation.
      return false;
    }

    if (this.settings.trashOnRemoteDelete) await vault.trash(notePath);
    else await vault.delete(notePath);
    await index.remove(notePath);
    return true;
  }

  /**
   * Encrypt everything that actually changed into the shadow working tree.
   * Compares plaintext hashes, so unchanged notes are never re-encrypted.
   */
  private async stageLocalChanges(
    vaultKey: VaultKey,
    _outcome: SyncOutcome,
    generation: number
  ): Promise<{ changed: { path: string; plaintext: Uint8Array }[]; deleted: string[] }> {
    const { vault, repo, index } = this.deps;

    const present = (await vault.list()).filter((path) => this.isSyncable(path));
    const changed: { path: string; plaintext: Uint8Array }[] = [];

    let unchanged = 0;
    for (const path of present) {
      // Encryption is the expensive part of a cycle, so a fenced cycle should stop
      // burning CPU here as well as stop writing into the shadow tree.
      this.checkpoint(generation);
      const plaintext = await vault.read(path);
      if (!(await index.hasChanged(path, plaintext))) {
        unchanged++;
        continue;
      }
      const ciphertext = await encryptBytes(plaintext, vaultKey);
      await repo.writeWorkingFile(path + CIPHER_SUFFIX, ciphertext);
      changed.push({ path, plaintext });
      // A path here that you did NOT edit is a hash-index regression: `was` is the
      // hash recorded at last sync, `now` is what the file hashes to today.
      this.deps.log.event("local.changed", {
        path,
        was: shortHash(index.get(path)?.sha256),
        now: shortHash(await sha256Hex(plaintext)),
        bytes: plaintext.byteLength,
      });
    }

    // A full scan also catches notes deleted while the plugin wasn't running, which
    // the in-memory dirty/deleted sets can't know about.
    //
    // `isSyncable` is re-tested here, and it is load-bearing rather than redundant.
    // `present` is already filtered, so WITHOUT this an excluded note that had been
    // synced previously looks "gone from the working set" and gets staged as a
    // DELETION — which is exactly the data-loss bug found on device 2026-08-07:
    // excluding a folder deleted its notes from the remote and, from there, trashed
    // them on every other device. Excluded means UNTRACKED, never deleted: an excluded
    // path is invisible to sync in both directions, and its index and base entries are
    // FROZEN so they can serve as the resync baseline if it is un-excluded later.
    const seen = new Set(present);
    const deleted = index.paths().filter((path) => !seen.has(path) && this.isSyncable(path));
    for (const path of deleted) {
      this.checkpoint(generation);
      await repo.deleteWorkingFile(path + CIPHER_SUFFIX);
      this.deps.log.event("local.deleted", { path });
    }
    this.deps.log.event("local.scan", { present: present.length, unchanged, changed: changed.length });

    return { changed, deleted };
  }

  /** Best-effort push on quit. Must be safe to fail. */
  tryQuickPushOnQuit(): void {
    if (this.running) return;
    void this.requestSync("quit").catch(() => {
      // The debounce and the next-launch push of leftovers are the real guarantee.
    });
  }

  /**
   * Replace all remote history with a single commit holding the current ciphertext.
   *
   * Runs under the SAME mutex as a sync cycle, so it can never overlap one — a squash
   * racing a sync could force-push a half-staged tree.
   *
   * **No unlocked session is required**: it only rewrites git history over ciphertext
   * that is already in the shadow tree. Nothing is decrypted or re-encrypted.
   */
  async compactHistory(): Promise<string> {
    return this.runExclusive(async () => {
      const { repo, log } = this.deps;

      // Compacting force-pushes THIS device's tree over everything on the remote. Doing
      // that from a stale local state would silently destroy other devices' commits, so
      // refuse unless we already contain the remote tip.
      const { remoteOid } = await repo.fetchRemote();
      const localHead = await repo.headOid();
      if (localHead === null) throw new Error("Nothing to compact yet — this device has never synced.");
      if (remoteOid !== null && remoteOid !== localHead && !(await repo.isAncestor(remoteOid, localHead))) {
        throw new Error(
          "Sync before compacting. The remote has changes this device does not have yet, " +
            "and compacting now would overwrite them."
        );
      }

      const message = `compact ${new Date().toISOString()} [${this.settings.deviceName || "device"}]`;
      const oid = await repo.squashAllHistory(message);
      log.event("compact.done", { commit: shortHash(oid) });
      return oid;
    });
  }

  /**
   * Re-wrap the master key under a new passphrase and publish it.
   *
   * **O(1)**: one Argon2 run, one small blob, one commit. No note is touched and no
   * note needs re-encrypting — the vault key is unchanged, only the lock on it moves.
   * Requires an unlocked session: you must already be able to open the vault.
   */
  async changePassphrase(newPassphrase: string): Promise<void> {
    if (this.isLocked()) throw new Error("Unlock the vault before changing its passphrase.");
    return this.runExclusive(async () => {
      const { repo, session, log } = this.deps;
      await repo.fetchRemote();
      await repo.fastForwardIfPossible();
      await session.changePassphrase(newPassphrase);

      const message = `passphrase ${new Date().toISOString()} [${this.settings.deviceName || "device"}]`;
      // Only the key blob can have changed, so scope staging to it.
      const oid = await repo.commitAll(message, [VAULT_KEY_PATH]);
      if (oid !== null) await repo.push();
      log.event("passphrase.changed", { commit: shortHash(oid) });
    });
  }

  /**
   * Replace the vault's encryption entirely, using THIS DEVICE's files as the new
   * source of truth. The last resort when the passphrase AND the recovery key are gone.
   *
   * Generates a new master key, re-encrypts every local note under it, and force-pushes
   * a single root commit — so the old ciphertext stops being readable with the old key.
   *
   * **The stale-remote guard that Compact history enforces is deliberately NOT applied
   * here, and cannot be.** That guard exists to stop a device overwriting remote commits
   * it has not fetched; but this device cannot decrypt remote content at all — that is
   * the situation it is recovering from. Refusing to proceed would make the feature
   * useless in exactly the case it exists for. What makes it acceptable is that other
   * devices hold their notes in PLAINTEXT locally: on their next sync the
   * rewrite-recovery path reclaims anything missing from the new tree and pushes it back.
   * The only content that cannot survive is content that exists nowhere in plaintext —
   * remote-only ciphertext no device can read. That is the security model working.
   */
  async resetEncryption(
    newPassphrase: string,
    onProgress?: (done: number, total: number) => void
  ): Promise<{ commit: string; reEncrypted: number }> {
    return this.runExclusive(async () => {
      const { repo, session, index, vault, log } = this.deps;
      await index.ensureLoaded();

      const key = await session.adoptNewKey(newPassphrase);

      // Drop every existing note blob. Anything the remote had that this device cannot
      // read is intentionally not carried over — see the doc comment.
      for (const tracked of await repo.listTrackedFiles()) {
        if (tracked !== VAULT_KEY_PATH) await repo.deleteWorkingFile(tracked);
      }

      const present = (await vault.list()).filter((path) => this.isSyncable(path));
      let done = 0;
      for (const path of present) {
        const plaintext = await vault.read(path);
        await repo.writeWorkingFile(path + CIPHER_SUFFIX, await encryptBytes(plaintext, key));
        done++;
        this.beat();
        if (done % 25 === 0 || done === present.length) onProgress?.(done, present.length);
      }

      const message = `reset encryption ${new Date().toISOString()} [${
        this.settings.deviceName || "device"
      }]`;
      const oid = await repo.squashAllHistory(message);

      // Plaintext hashes are unchanged by re-encryption, so the index stays valid; but
      // refresh it so notes that were never indexed are recorded as synced now.
      for (const path of present) await index.setSynced(path, await vault.read(path));
      await index.save();
      this.dirty.clear();
      this.deleted.clear();

      log.event("encryption.reset", { commit: shortHash(oid), reEncrypted: present.length });
      return { commit: oid, reEncrypted: present.length };
    });
  }

  /**
   * Run an exclusive maintenance operation under the sync mutex. Not a sync cycle: no
   * fetch-unlock-merge pipeline, no index update — just mutual exclusion, the watchdog,
   * and the same settle handling so a deferred auto-lock still lands.
   */
  private async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running) throw new EngineBusyError();

    const generation = ++this.generation;
    this.running = true;
    this.cycleStartedAt = Date.now();
    this.lastProgressAt = Date.now();
    this.armWatchdog();
    this.setStatus({ kind: "syncing" });
    try {
      const result = await fn();
      if (generation === this.generation) {
        // Compact can legitimately run while locked; same truthfulness rule applies.
        this.setStatus(
          this.isLocked() ? this.lockedStatus() : { kind: "synced", at: Date.now(), changed: 0, deleted: 0 }
        );
      }
      return result;
    } finally {
      if (generation === this.generation) {
        this.clearWatchdog();
        this.running = false;
        this.onCycleSettled();
        if (this.queued) {
          this.queued = false;
          void this.requestSync("debounce");
        }
      }
    }
  }

  /**
   * Notices must never carry the auth token, which git errors quote back in URLs.
   * An expired or de-scoped token is the most common real-world failure, so lead with
   * advice when the status code tells us that is what happened.
   */
  private describe(e: unknown): string {
    const advice = explainRemoteError(e);
    const raw = describeError(e, [this.settings.authToken]);
    return advice ? `${advice} (${raw})` : raw;
  }

  private isSyncable(path: string): boolean {
    if (path.startsWith(".obsidian/") || path.startsWith(".trash/")) return false;
    if (path.endsWith(CIPHER_SUFFIX)) return false;
    return !this.settings.excludedFolders.some((f) => f && path.startsWith(f.replace(/\/?$/, "/")));
  }
}

/** "Notes/Ideas.md.gpg" -> "Notes/Ideas.md"; null for anything not a synced blob. */
function toNotePath(repoPath: string): string | null {
  if (repoPath === VAULT_KEY_PATH) return null;
  if (!repoPath.endsWith(CIPHER_SUFFIX)) return null;
  return repoPath.slice(0, -CIPHER_SUFFIX.length);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}


