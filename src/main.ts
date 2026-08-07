import { Notice, Plugin, TFile } from "obsidian";
import { ObsyncSettings, DEFAULT_SETTINGS, ObsyncSettingTab } from "./settings";
import { PassphraseSession } from "./crypto";
import { SyncEngine } from "./syncEngine";

export default class ObsyncPlugin extends Plugin {
  settings: ObsyncSettings;
  session: PassphraseSession;
  engine: SyncEngine;

  async onload() {
    await this.loadSettings();
    this.session = new PassphraseSession(this);
    this.engine = new SyncEngine(this, this.session);

    this.addSettingTab(new ObsyncSettingTab(this.app, this));

    this.addCommand({ id: "sync-now", name: "Sync now", callback: () => this.engine.requestSync("manual") });
    this.addCommand({ id: "lock", name: "Lock (forget passphrase)", callback: () => this.session.lock() });
    this.addCommand({ id: "compact-history", name: "Compact history", callback: () => this.engine.compactHistory() });

    // Mark files dirty on modify/create/delete/rename -> debounce a sync.
    this.registerEvent(this.app.vault.on("modify", (f) => f instanceof TFile && this.engine.markDirty(f.path)));
    this.registerEvent(this.app.vault.on("create", (f) => f instanceof TFile && this.engine.markDirty(f.path)));
    this.registerEvent(this.app.vault.on("delete", (f) => this.engine.markDeleted(f.path)));
    this.registerEvent(this.app.vault.on("rename", (f, old) => { this.engine.markDeleted(old); if (f instanceof TFile) this.engine.markDirty(f.path); }));

    // Startup sequence: wait for layout, prompt passphrase, verify, initial sync.
    this.app.workspace.onLayoutReady(async () => {
      try {
        await this.session.ensureUnlocked(); // modal + check-blob verification
        await this.engine.startupSync();     // pull -> decrypt -> merge -> push leftovers
      } catch (e) {
        new Notice("Obsync: working offline — will sync when possible.");
      }
      this.engine.startScheduler(); // debounce + safety interval
    });

    // TODO(M3): also trigger sync on app resume/visibility change for mobile.
  }

  async onunload() {
    // Best-effort fast push; must be safe to fail (leftovers push on next launch).
    this.engine.tryQuickPushOnQuit();
  }

  async loadSettings() { this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData()); }
  async saveSettings() { await this.saveData(this.settings); }
}
