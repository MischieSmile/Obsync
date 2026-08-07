import { App, Modal, Notice, Plugin, Setting, TFile } from "obsidian";
import zxcvbn from "zxcvbn";
import { PassphraseSession, type PassphrasePrompt } from "./crypto";
import { GitRepo, explainRemoteError } from "./git";
import { createObsidianHttp } from "./http";
import { HashIndex } from "./hashIndex";
import { DebugLog } from "./log";
import { describeError } from "./redact";
import { ObsyncSettings, DEFAULT_SETTINGS, ObsyncSettingTab } from "./settings";
import { SyncEngine, type SyncStatus, type VaultIO } from "./syncEngine";

/** Plugin data lives here; the shadow repo is a subdirectory of it. */
const DATA_DIR = ".obsidian/plugins/obsync";

/** zxcvbn score required for a new passphrase. The passphrase IS the security model. */
const MIN_PASSPHRASE_SCORE = 3;

export default class ObsyncPlugin extends Plugin {
  settings: ObsyncSettings;
  session: PassphraseSession;
  engine: SyncEngine;
  repo: GitRepo;
  index: HashIndex;
  log: DebugLog;
  private statusBar: HTMLElement | null = null;
  private status: SyncStatus = { kind: "idle" };

  async onload() {
    await this.loadSettings();

    // Secrets are read lazily so a token pasted later is still redacted.
    this.log = new DebugLog(
      () => this.settings.debugLogging,
      () => [this.settings.authToken]
    );
    // requestUrl, not browser fetch: see src/http.ts.
    this.repo = new GitRepo(this.app.vault.adapter, () => this.settings, createObsidianHttp());
    this.index = new HashIndex(this.app.vault.adapter, DATA_DIR);
    this.session = new PassphraseSession(this);
    this.session.configure(this.repo.vaultKeyStore(), new ModalPassphrasePrompt(this.app));

    this.engine = new SyncEngine({
      session: this.session,
      repo: this.repo,
      index: this.index,
      vault: new ObsidianVaultIO(this.app),
      log: this.log,
      getSettings: () => this.settings,
      notify: (message) => new Notice(message),
      registerInterval: (id) => this.registerInterval(id),
      onStatus: (status) => this.renderStatus(status),
    });

    // Sync without opening settings, and see at a glance whether work is pending —
    // which is what gives you confidence to quit.
    this.addRibbonIcon("refresh-cw", "Obsync: sync now", () => this.engine.requestSync("manual"));

    this.statusBar = this.addStatusBarItem();
    this.statusBar.addClass("obsync-status");
    this.statusBar.addEventListener("click", () => this.engine.requestSync("manual"));
    this.renderStatus({ kind: "idle" });
    // "synced 2m ago" goes stale on its own, so repaint periodically.
    this.registerInterval(window.setInterval(() => this.renderStatus(this.status), 30_000));

    this.addSettingTab(new ObsyncSettingTab(this.app, this));

    this.addCommand({ id: "sync-now", name: "Sync now", callback: () => this.engine.requestSync("manual") });
    this.addCommand({
      id: "lock",
      name: "Lock (forget passphrase)",
      callback: () => {
        this.session.lock();
        new Notice("Obsync: passphrase forgotten.");
      },
    });
    this.addCommand({ id: "compact-history", name: "Compact history", callback: () => this.compactHistory() });
    this.addCommand({ id: "copy-debug-log", name: "Copy debug log", callback: () => this.copyDebugLog() });

    // Mark files dirty on modify/create/delete/rename -> debounce a sync.
    this.registerEvent(this.app.vault.on("modify", (f) => f instanceof TFile && this.engine.markDirty(f.path)));
    this.registerEvent(this.app.vault.on("create", (f) => f instanceof TFile && this.engine.markDirty(f.path)));
    this.registerEvent(this.app.vault.on("delete", (f) => this.engine.markDeleted(f.path)));
    this.registerEvent(this.app.vault.on("rename", (f, old) => { this.engine.markDeleted(old); if (f instanceof TFile) this.engine.markDirty(f.path); }));

    // Startup sequence: wait for layout, prompt passphrase, verify, initial sync.
    this.app.workspace.onLayoutReady(async () => {
      if (this.settings.repoUrl) {
        try {
          await this.engine.startupSync(); // fetch -> unlock -> merge -> push leftovers
        } catch (e) {
          const advice = explainRemoteError(e);
          new Notice(advice ? `Obsync: ${advice}` : "Obsync: working offline — will sync when possible.");
          // Redacted: git errors quote the request URL, which carries the auth token.
          console.error("Obsync startup sync failed:", describeError(e, [this.settings.authToken]));
        }
      } else {
        new Notice("Obsync: set a repository URL in settings to start syncing.");
      }
      // Always arm the scheduler. A first run is configured through the settings tab
      // AFTER layout is ready, so returning early here left auto-sync dead until the
      // next restart — the debounce would never fire and edits would sit unpushed.
      this.engine.startScheduler();
    });

    // TODO(M3): also trigger sync on app resume/visibility change for mobile.
  }

  async onunload() {
    // Best-effort fast push; must be safe to fail (leftovers push on next launch).
    this.engine?.tryQuickPushOnQuit();
  }

  private renderStatus(status: SyncStatus) {
    this.status = status;
    const el = this.statusBar;
    if (!el) return;

    el.removeClass("obsync-status-error");
    switch (status.kind) {
      case "syncing":
        el.setText("Obsync: syncing…");
        el.setAttr("aria-label", "Obsync is syncing. Click to sync now.");
        break;
      case "synced": {
        const summary =
          status.changed === 0 && status.deleted === 0
            ? "up to date"
            : `${status.changed} changed, ${status.deleted} deleted`;
        el.setText(`Obsync: ${describeAge(status.at)}`);
        el.setAttr("aria-label", `Last sync: ${summary}. Click to sync now.`);
        break;
      }
      case "error":
        el.addClass("obsync-status-error");
        el.setText("Obsync: sync failed");
        el.setAttr("aria-label", `${status.message} Click to retry.`);
        break;
      default:
        el.setText("Obsync: idle");
        el.setAttr("aria-label", "Click to sync now.");
    }
  }

  async copyDebugLog() {
    const contents = this.log.contents();
    if (!contents) {
      new Notice("Obsync: no debug log yet — enable Debug logging in settings, then sync.");
      return;
    }
    await navigator.clipboard.writeText(contents);
    new Notice(`Obsync: copied ${contents.split("\n").length} log lines to the clipboard.`);
  }

  private async compactHistory() {
    try {
      await this.engine.compactHistory();
    } catch (e) {
      new Notice(`Obsync: ${describeError(e, [this.settings.authToken])}`);
    }
  }

  async loadSettings() { this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData()); }
  async saveSettings() { await this.saveData(this.settings); }
}

/** Adapts Obsidian's vault to the engine's VaultIO port. */
class ObsidianVaultIO implements VaultIO {
  constructor(private app: App) {}

  async list(): Promise<string[]> {
    // getFiles() is the in-memory index and already excludes .obsidian and .trash.
    return this.app.vault.getFiles().map((f) => f.path);
  }

  async read(path: string): Promise<Uint8Array> {
    return new Uint8Array(await this.app.vault.adapter.readBinary(path));
  }

  async write(path: string, data: Uint8Array): Promise<void> {
    const slash = path.lastIndexOf("/");
    if (slash !== -1) await this.ensureFolder(path.slice(0, slash));
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    await this.app.vault.adapter.writeBinary(path, copy.buffer);
  }

  async exists(path: string): Promise<boolean> {
    return this.app.vault.adapter.exists(path);
  }

  async trash(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    // system: false routes to the vault's .trash, which stays inside the vault and is
    // recoverable from within Obsidian.
    if (file) await this.app.vault.trash(file, false);
  }

  async delete(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (file) await this.app.vault.delete(file);
  }

  private async ensureFolder(dir: string): Promise<void> {
    const segments = dir.split("/").filter(Boolean);
    for (let i = 1; i <= segments.length; i++) {
      const partial = segments.slice(0, i).join("/");
      if (!(await this.app.vault.adapter.exists(partial))) {
        await this.app.vault.adapter.mkdir(partial);
      }
    }
  }
}

/** Opens the modal and resolves what the user typed. */
class ModalPassphrasePrompt implements PassphrasePrompt {
  constructor(private app: App) {}

  ask(options: { create: boolean; retry: boolean }): Promise<string | null> {
    return new Promise((resolve) => {
      new PassphraseModal(this.app, options, resolve).open();
    });
  }
}

/**
 * Passphrase entry. On create, enforces a zxcvbn score and asks for confirmation —
 * there is no recovery path, so a typo here would make the vault unreadable.
 * The value is handed straight to the session and never stored on the modal.
 */
class PassphraseModal extends Modal {
  private value = "";
  private confirmValue = "";
  private settled = false;

  constructor(
    app: App,
    private options: { create: boolean; retry: boolean },
    private resolve: (value: string | null) => void
  ) {
    super(app);
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("obsync-passphrase-modal");

    contentEl.createEl("h2", {
      text: this.options.create ? "Set your Obsync passphrase" : "Enter your Obsync passphrase",
    });

    if (this.options.create) {
      contentEl.createEl("p", {
        text:
          "This passphrase protects the key that encrypts every note before it leaves " +
          "this device. It is never stored or sent anywhere, and it cannot be recovered — " +
          "if you forget it, the synced notes are unreadable. You will type this same " +
          "passphrase on every device. Use a long passphrase of several random words.",
      });
    }
    if (this.options.retry) {
      const warning = contentEl.createEl("p", { text: "That passphrase didn't match. Try again." });
      warning.addClass("obsync-error");
    }

    const feedback = contentEl.createEl("p");
    feedback.addClass("obsync-strength");

    new Setting(contentEl).setName("Passphrase").addText((text) => {
      text.inputEl.type = "password";
      text.inputEl.focus();
      text.onChange((v) => {
        this.value = v;
        if (this.options.create) this.showStrength(feedback);
      });
      text.inputEl.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter" && !this.options.create) this.submit();
      });
    });

    if (this.options.create) {
      new Setting(contentEl).setName("Confirm passphrase").addText((text) => {
        text.inputEl.type = "password";
        text.onChange((v) => {
          this.confirmValue = v;
        });
      });
    }

    new Setting(contentEl)
      .addButton((button) =>
        button
          .setButtonText(this.options.create ? "Set passphrase" : "Unlock")
          .setCta()
          .onClick(() => this.submit())
      )
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()));
  }

  private showStrength(target: HTMLElement) {
    if (!this.value) {
      target.setText("");
      return;
    }
    const { score, feedback } = zxcvbn(this.value);
    const labels = ["very weak", "weak", "fair", "strong", "very strong"];
    const hint = feedback.warning || feedback.suggestions[0] || "";
    target.setText(`Strength: ${labels[score]}${hint ? ` — ${hint}` : ""}`);
    target.toggleClass("obsync-strength-ok", score >= MIN_PASSPHRASE_SCORE);
  }

  private submit() {
    if (!this.value) return;

    if (this.options.create) {
      if (zxcvbn(this.value).score < MIN_PASSPHRASE_SCORE) {
        new Notice("Obsync: that passphrase is too weak. Use several random words.");
        return;
      }
      if (this.value !== this.confirmValue) {
        new Notice("Obsync: the two passphrases don't match.");
        return;
      }
    }

    this.settled = true;
    const value = this.value;
    this.close();
    this.resolve(value);
  }

  onClose() {
    this.contentEl.empty();
    // Cancelled: the session stays locked and the caller re-prompts next cycle.
    if (!this.settled) this.resolve(null);
    this.value = "";
    this.confirmValue = "";
  }
}

/** "synced just now" / "synced 4m ago" — precise enough to trust before quitting. */
function describeAge(at: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 45) return "synced just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `synced ${minutes}m ago`;
  return `synced ${Math.round(minutes / 60)}h ago`;
}
