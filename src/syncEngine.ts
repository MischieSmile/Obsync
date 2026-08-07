import { Notice } from "obsidian";
import type ObsyncPlugin from "./main";
import type { PassphraseSession } from "./crypto";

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

  constructor(private plugin: ObsyncPlugin, private session: PassphraseSession) {}

  markDirty(path: string) { if (this.isSyncable(path)) { this.dirty.add(path); this.scheduleDebounced(); } }
  markDeleted(path: string) { if (this.isSyncable(path)) { this.deleted.add(path); this.scheduleDebounced(); } }

  startScheduler() {
    const mins = this.plugin.settings.intervalMinutes;
    if (mins > 0) this.plugin.registerInterval(window.setInterval(() => this.requestSync("interval"), mins * 60_000));
  }

  private scheduleDebounced() {
    if (this.debounceTimer) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = window.setTimeout(() => this.requestSync("debounce"),
      this.plugin.settings.debounceSeconds * 1000);
  }

  async requestSync(_reason: "manual" | "debounce" | "interval" | "startup") {
    if (this.running) { this.queued = true; return; }
    this.running = true;
    try { await this.runCycle(); }
    catch (e) { new Notice("Obsync: sync failed — will retry. " + (e as Error).message); }
    finally {
      this.running = false;
      if (this.queued) { this.queued = false; this.requestSync("debounce"); }
    }
  }

  async startupSync() { /* ensureCloned -> requestSync("startup"); on fresh clone, full decrypt pass */ }
  async runCycle() { /* TODO: the 5 steps above */ }
  tryQuickPushOnQuit() { /* TODO best-effort, no awaiting guarantees */ }
  async compactHistory() { /* TODO confirm dialog -> git.squashAllHistory() */ }

  private isSyncable(path: string): boolean {
    if (path.startsWith(".obsidian/") || path.startsWith(".trash/")) return false;
    return !this.plugin.settings.excludedFolders.some((f) => f && path.startsWith(f.replace(/\/?$/, "/")));
  }
}
