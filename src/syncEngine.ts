import {
  VAULT_KEY_PATH,
  encryptBytes,
  decryptBytes,
  type PassphraseSession,
  type VaultKey,
} from "./crypto";
import { explainRemoteError, type GitRepo } from "./git";
import { shortHash, type DebugLog } from "./log";
import { sha256Hex, type HashIndex } from "./hashIndex";
import { conflictFileName, mergeNote } from "./merge";
import { describeError } from "./redact";
import type { ObsyncSettings } from "./settings";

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
}

export interface SyncOutcome {
  changed: number;
  deleted: number;
  pulled: number;
  conflicts: string[];
  committed: boolean;
  pushed: boolean;
}

export type SyncReason = "manual" | "debounce" | "interval" | "startup" | "quit";

/** Drives the status bar. */
export type SyncStatus =
  | { kind: "idle" }
  | { kind: "syncing" }
  | { kind: "synced"; at: number; changed: number; deleted: number }
  | { kind: "error"; message: string };

const decoder = new TextDecoder();
const encoder = new TextEncoder();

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
 */
export class SyncEngine {
  private dirty = new Set<string>();
  private deleted = new Set<string>();
  private running = false;
  private queued = false;
  private debounceTimer: number | null = null;
  private status: SyncStatus = { kind: "idle" };

  constructor(private deps: SyncEngineDeps) {}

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
      this.scheduleDebounced();
    }
  }

  markDeleted(path: string) {
    if (this.isSyncable(path)) {
      this.deleted.add(path);
      this.dirty.delete(path);
      this.scheduleDebounced();
    }
  }

  startScheduler() {
    const mins = this.settings.intervalMinutes;
    if (mins > 0) {
      this.deps.registerInterval(window.setInterval(() => this.requestSync("interval"), mins * 60_000));
    }
  }

  private scheduleDebounced() {
    if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = window.setTimeout(
      () => this.requestSync("debounce"),
      this.settings.debounceSeconds * 1000
    );
  }

  async requestSync(reason: SyncReason): Promise<void> {
    if (this.running) {
      this.queued = true;
      return;
    }
    this.running = true;
    this.setStatus({ kind: "syncing" });
    try {
      const outcome = await this.runCycle(reason);
      this.setStatus({
        kind: "synced",
        at: Date.now(),
        changed: outcome.changed,
        deleted: outcome.deleted,
      });
    } catch (e) {
      this.deps.log.failure("cycle.failed", e);
      const message = this.describe(e);
      this.setStatus({ kind: "error", message });
      this.deps.notify(`Obsync: sync failed — will retry. ${message}`);
    } finally {
      this.running = false;
      if (this.queued) {
        this.queued = false;
        void this.requestSync("debounce");
      }
    }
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

    // A manual sync can be the very first thing that runs, so never assume startupSync
    // already loaded the index — an empty index makes every note look changed.
    await index.ensureLoaded();
    log.event("cycle.start", { reason, device: this.settings.deviceName, indexed: index.paths().length });

    // Fetch BEFORE unlocking. The wrapped key lives in the remote tip, and a device
    // joining an existing vault has none locally yet — unlocking first would find no
    // blob, fall into "create" mode, and mint a SECOND master key nobody else has.
    await repo.ensureCloned();
    const { remoteOid } = await repo.fetchRemote();
    log.event("cycle.fetched", { branch: await repo.branchName(), remote: shortHash(remoteOid) });

    // Only now can the passphrase be checked, by unwrapping the real key blob, still
    // BEFORE any decrypted bytes can reach the vault.
    const vaultKey = await session.ensureUnlocked();
    const localHead = await repo.headOid();
    log.event("cycle.unlocked", { local: shortHash(localHead) });

    if (remoteOid && remoteOid !== localHead) {
      const applied = await this.integrateRemote(localHead, remoteOid, vaultKey, outcome);
      outcome.pulled = applied;
    }

    // Encrypt local work AFTER integrating, so merged content is what gets committed.
    const { changed, deleted } = await this.stageLocalChanges(vaultKey, outcome);
    outcome.changed = changed.length;
    outcome.deleted = deleted.length;

    const message = `sync ${new Date().toISOString()} (${changed.length} changed, ${deleted.length} deleted) [${
      this.settings.deviceName || "device"
    }]`;
    const commitOid = await repo.commitAll(message);
    outcome.committed = commitOid !== null;
    log.event("cycle.commit", {
      commit: shortHash(commitOid),
      changed: changed.length,
      deleted: deleted.length,
    });

    if (commitOid !== null) {
      await repo.push();
      outcome.pushed = true;
      log.event("cycle.pushed", { commit: shortHash(commitOid) });
    } else {
      // Nothing staged. If this happens when you DID edit something, the hash index
      // or the file watcher is at fault, not git.
      log.event("cycle.nothing-to-push");
    }

    // Step 5: only now is it safe to claim these are synced.
    for (const { path, plaintext } of changed) await index.setSynced(path, plaintext);
    for (const path of deleted) await index.remove(path);
    await index.save();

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
    outcome: SyncOutcome
  ): Promise<number> {
    const { repo, index } = this.deps;

    const log = this.deps.log;
    const base = localHead ? await repo.findMergeBase(localHead, remoteOid) : null;
    const changes = await repo.diffTrees(base, remoteOid);
    let applied = 0;
    // The commit author IS the remote device name, so a conflict file can name the
    // device its contents actually came from rather than this one.
    const remoteDevice = (await repo.commitAuthorName(remoteOid)) ?? "another device";
    log.event("remote.changes", { base: shortHash(base), count: changes.length });

    for (const change of changes) {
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
    await repo.resetTo(remoteOid);
    await index.save();
    log.event("remote.converged", { onto: shortHash(remoteOid), applied });
    return applied;
  }

  /** Write remote content into the vault, merging when we've also changed the note. */
  private async applyRemoteContent(
    notePath: string,
    remoteBytes: Uint8Array,
    remoteDevice: string,
    outcome: SyncOutcome
  ): Promise<boolean> {
    const { vault, index } = this.deps;

    if (!(await vault.exists(notePath))) {
      await vault.write(notePath, remoteBytes);
      this.deps.log.event("remote.apply", { path: notePath, decision: "new-locally" });
      return true;
    }

    const localBytes = await vault.read(notePath);
    if (!(await index.hasChanged(notePath, localBytes))) {
      // We haven't touched it since the last sync — the remote wins outright.
      await vault.write(notePath, remoteBytes);
      this.deps.log.event("remote.apply", { path: notePath, decision: "remote-wins" });
      return true;
    }

    if (sameBytes(localBytes, remoteBytes)) {
      this.deps.log.event("remote.apply", { path: notePath, decision: "identical" });
      return false;
    }

    // Both sides changed. Merge at the plaintext level; never write conflict markers.
    const baseText = await index.readBase(notePath);
    if (baseText !== null) {
      const merged = mergeNote(baseText, decoder.decode(localBytes), decoder.decode(remoteBytes));
      if (merged.ok) {
        await vault.write(notePath, encoder.encode(merged.merged));
        this.deps.log.event("remote.apply", { path: notePath, decision: "merged" });
        return true;
      }
    }
    this.deps.log.event("remote.apply", {
      path: notePath,
      decision: "conflict",
      reason: baseText === null ? "no-base-snapshot" : "overlapping-edits",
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
    _outcome: SyncOutcome
  ): Promise<{ changed: { path: string; plaintext: Uint8Array }[]; deleted: string[] }> {
    const { vault, repo, index } = this.deps;

    const present = (await vault.list()).filter((path) => this.isSyncable(path));
    const changed: { path: string; plaintext: Uint8Array }[] = [];

    let unchanged = 0;
    for (const path of present) {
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
    const seen = new Set(present);
    const deleted = index.paths().filter((path) => !seen.has(path));
    for (const path of deleted) {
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

  async compactHistory(): Promise<void> {
    await this.deps.repo.squashAllHistory();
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


