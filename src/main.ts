import { App, Menu, Modal, Notice, Plugin, Setting, TFile, requestUrl } from "obsidian";
import { VAULT_KEY_PATH, PassphraseSession, type PassphrasePrompt } from "./crypto";
import { fetchRepoVisibility } from "./repoVisibility";
import { GitRepo, explainRemoteError } from "./git";
import { createObsidianHttp } from "./http";
import { HashIndex } from "./hashIndex";
import { describeStrength, scorePassphrase } from "./passphraseStrength";
import { coalesce } from "./lifecycle";
import { formatRecoveryKey } from "./recoveryKey";
import { DebugLog } from "./log";
import { describeError } from "./redact";
import { ObsyncSettings, DEFAULT_SETTINGS, ObsyncSettingTab } from "./settings";
import { SyncEngine, type SyncStatus, type VaultIO } from "./syncEngine";

/** Plugin data lives here; the shadow repo is a subdirectory of it. */
const DATA_DIR = ".obsidian/plugins/obsync";


export default class ObsyncPlugin extends Plugin {
  settings: ObsyncSettings;
  session: PassphraseSession;
  engine: SyncEngine;
  repo: GitRepo;
  index: HashIndex;
  log: DebugLog;
  private statusBar: HTMLElement | null = null;
  /** One recovery-key offer per unlock, not one per status change. */
  private recoveryOfferShown = false;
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
    this.session.configure(this.repo.vaultKeyStore(), new ModalPassphrasePrompt(this.app), {
      // A recovery key is validated by decrypting something the vault actually made.
      read: async () => {
        for (const path of await this.repo.listTrackedFiles()) {
          if (path === VAULT_KEY_PATH) continue;
          const blob = await this.repo.readBlobIfPresent(path);
          if (blob) return blob;
        }
        return null; // Nothing synced yet — see recoveryKeyOpensVault.
      },
    });

    this.engine = new SyncEngine({
      session: this.session,
      repo: this.repo,
      index: this.index,
      vault: new ObsidianVaultIO(this.app),
      log: this.log,
      getSettings: () => this.settings,
      notify: (message) => new Notice(message),
      registerInterval: (id) => this.registerInterval(id),
      checkRepoVisibility: (url, token) => fetchRepoVisibility(url, token, requestUrl),
      confirmPublicRepo: (url) => this.confirmPublicRepo(url),
      onStatus: (status) => {
        this.renderStatus(status);
        // Every unlock path ends in a status change, so hooking here covers all three
        // prompting triggers at once. Wiring it to the individual sync call sites
        // instead is what left manual and resume without the offer — see the method.
        this.offerPassphraseAfterRecovery();
        // Both offers are self-limiting, and they are mutually exclusive in practice:
        // an unlock either MINTED the key or opened an existing one.
        void this.offerRecoveryKeyAtCreation();
      },
    });

    // Sync without opening settings, and see at a glance whether work is pending —
    // which is what gives you confidence to quit.
    const ribbon = this.addRibbonIcon("refresh-cw", "Obsync: sync now", () => this.engine.requestSync("manual"));
    // Right-click reaches the other actions without opening settings or the palette.
    this.registerDomEvent(ribbon, "contextmenu", (event) => {
      event.preventDefault();
      const menu = new Menu();
      menu.addItem((item) =>
        item.setTitle("Sync now").setIcon("refresh-cw").onClick(() => this.engine.requestSync("manual"))
      );
      menu.addItem((item) =>
        item
          .setTitle(this.engine.isLocked() ? "Locked — sync to unlock" : "Lock (forget passphrase)")
          .setIcon("lock")
          .setDisabled(this.engine.isLocked())
          .onClick(() => {
            this.engine.lock();
            new Notice("Obsync: vault key forgotten.");
          })
      );
      menu.addItem((item) =>
        item.setTitle("Copy debug log").setIcon("clipboard-copy").onClick(() => this.copyDebugLog())
      );
      menu.showAtMouseEvent(event);
    });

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
        // Through the engine, so this shares the auto-lock path: it updates the status
        // bar and, if a cycle is mid-flight, waits for it to settle rather than pulling
        // the key out from under it.
        this.engine.lock();
        new Notice("Obsync: vault key forgotten.");
      },
    });
    this.addCommand({ id: "compact-history", name: "Compact history", callback: () => this.compactHistory() });
    this.addCommand({ id: "copy-debug-log", name: "Copy debug log", callback: () => this.copyDebugLog() });
    this.addCommand({ id: "change-passphrase", name: "Change passphrase", callback: () => this.changePassphrase() });
    this.addCommand({ id: "show-recovery-key", name: "Show recovery key", callback: () => this.showRecoveryKey() });
    this.addCommand({ id: "reset-encryption", name: "Reset encryption", callback: () => this.resetEncryption() });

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
          this.offerPassphraseAfterRecovery();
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

    this.registerLifecycleEvents();
  }

  /**
   * Mobile lifecycle. Obsidian's API has NO foreground/background or resume event —
   * the only lifecycle hook it exposes is `workspace.on('quit')`, which is a desktop
   * quit signal — so this is driven from DOM events instead. No new dependency: these
   * are plain WebView events, and Capacitor is not involved.
   *
   * Measured on Android (see CLAUDE.md G1): `onunload` does NOT fire when the app is
   * swiped away, so quit semantics cannot be relied on for the last push. Visibility
   * is the signal that actually arrives.
   */
  private registerLifecycleEvents() {
    // Measured on Android: one foreground transition delivers 2-3 resume signals across
    // these listeners. Coalesce at the source so consumers get one logical resume —
    // see src/lifecycle.ts.
    const onResume = coalesce(() => this.engine.onAppResume());
    const onHide = coalesce(() => this.engine.onAppHide());

    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "visible") onResume();
      else onHide();
    });

    // Chromium's Page Lifecycle API. `resume` is additive to visibilitychange, but
    // `freeze` is deliberately NOT wired to the push: it fires as execution stops, so
    // starting a request there guarantees it stalls. Log only. See onAppFreeze.
    if ("onfreeze" in document) {
      this.registerDomEvent(document, "freeze" as keyof DocumentEventMap, () => this.engine.onAppFreeze());
    }
    if ("onresume" in document) {
      this.registerDomEvent(document, "resume" as keyof DocumentEventMap, () => onResume());
    }
  }

  async onunload() {
    // Best-effort fast push; must be safe to fail (leftovers push on next launch).
    this.engine?.tryQuickPushOnQuit();
  }

  private renderStatus(status: SyncStatus) {
    this.status = status;
    const el = this.statusBar;
    if (!el) return;

    el.removeClasses(["obsync-status-error", "obsync-status-pending", "obsync-status-locked"]);
    switch (status.kind) {
      case "syncing":
        el.setText("Obsync: syncing…");
        el.setAttr("aria-label", "Obsync is syncing. Click to sync now.");
        break;
      case "synced": {
        // Edits made since that sync are the more useful thing to show: "synced 2m ago"
        // while three notes sit unpushed reads as done when it is not.
        if (this.engine?.hasPendingWork()) {
          el.addClass("obsync-status-pending");
          el.setText("Obsync: changes pending");
          el.setAttr("aria-label", "Edits are waiting to sync. Click to sync now.");
          break;
        }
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
      case "locked":
        el.addClass("obsync-status-locked");
        // The single, quiet indication that auto-lock has fired. Background syncing is
        // suppressed while locked, so without this the plugin would just look asleep.
        // `pending` matters: "locked" on its own reads as a resting state, and edits
        // waiting on an unlock must never be mistaken for saved work.
        el.setText(status.pending ? "Obsync: locked — changes pending" : "Obsync: locked");
        el.setAttr(
          "aria-label",
          status.pending
            ? "Obsync is locked and has unsynced changes. Click to unlock and sync."
            : "Obsync is locked. Click to unlock and sync."
        );
        break;
      default:
        if (this.engine?.hasPendingWork()) {
          el.addClass("obsync-status-pending");
          el.setText("Obsync: changes pending");
          el.setAttr("aria-label", "Edits are waiting to sync. Click to sync now.");
          break;
        }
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

  /**
   * Ask for a NEW passphrase through the same zxcvbn gate as creation. Returns null if
   * the user cancels. Used by Change passphrase and Reset encryption, so neither can
   * drift from the strength rule applied at setup.
   */
  /**
   * `changing` only affects the copy. Reset encryption genuinely mints a first
   * passphrase for a brand-new key, so it keeps the create wording; Change passphrase
   * is replacing one that already works and says so.
   */
  private askNewPassphrase(changing = false): Promise<string | null> {
    return new Promise((resolve) => {
      new PassphraseModal(this.app, { create: true, retry: false, changing }, resolve).open();
    });
  }

  async changePassphrase() {
    if (this.engine.isLocked()) {
      new Notice("Obsync: unlock the vault first — changing the passphrase needs the current one.");
      return;
    }
    const next = await this.askNewPassphrase(true);
    if (next === null) return;
    try {
      await this.engine.changePassphrase(next);
      new Notice("Obsync: passphrase changed. Other devices will ask for the new one.");
    } catch (e) {
      new Notice(`Obsync: ${describeError(e, [this.settings.authToken])}`);
    }
  }

  /**
   * Warn that the remote is PUBLIC, and record the answer against that URL.
   *
   * Filenames are plaintext and mirrored 1:1, so a public repo publishes every note
   * title and folder name. Contents stay encrypted, which is why this warns rather than
   * refuses: publishing an encrypted vault in the open is a legitimate choice, just not
   * one anybody should make by accident.
   *
   * Keyed by URL, so pointing at a different repository asks again — the acknowledgment
   * is about one repository being public, not about having once dismissed a dialog.
   */
  async confirmPublicRepo(repoUrl: string): Promise<boolean> {
    const accepted = await new Promise<boolean>((resolve) => {
      new ConfirmModal(
        this.app,
        {
          title: "This repository is public",
          body: [
            "Anyone on the internet can see this repository, and Obsync does not encrypt " +
              "file names. Every note TITLE and every folder name will be publicly " +
              "readable, along with when you edit them.",
            "The note contents stay encrypted. Nobody can read what is inside them " +
              "without your passphrase.",
            "If that is not what you want, make the repository private on GitHub — it " +
              "takes a moment and nothing here has to change.",
          ],
          confirmText: "I understand — sync anyway",
          cancelText: "Don't sync yet",
        },
        resolve
      ).open();
    });

    if (accepted && !this.settings.acknowledgedPublicRepos.includes(repoUrl)) {
      this.settings.acknowledgedPublicRepos.push(repoUrl);
      await this.saveSettings();
    }
    return accepted;
  }

  /**
   * Setup-time check, so a public repo is caught while the user is still in settings
   * rather than at the first push. Silent unless the answer is a definite "public".
   */
  async warnIfPublicRepo() {
    const { repoUrl, authToken, acknowledgedPublicRepos } = this.settings;
    if (!repoUrl || acknowledgedPublicRepos.includes(repoUrl)) return;

    const visibility = await fetchRepoVisibility(repoUrl, authToken, requestUrl);
    this.log.event("repo.visibility", { visibility, when: "setup" });
    if (visibility !== "public") return;
    await this.confirmPublicRepo(repoUrl);
  }

  /**
   * The vault key was just minted — offer to save a recovery key while it is free.
   *
   * Creation is the moment this matters most and costs least: until it happens the
   * passphrase is the ONLY way into the vault, and a user who never opens settings has
   * no recovery path at all. The security rules always specified the export as offered
   * "at creation, and retroactively"; only the retroactive half was built, which the
   * README validation caught.
   *
   * Offered, never forced, like every other step in this feature. `justMintedVaultKey`
   * is consume-once, so declining is final for the session rather than nagging on the
   * next sync, and the settings action stays available for good.
   */
  private async offerRecoveryKeyAtCreation() {
    if (!this.session.justMintedVaultKey()) return;

    const wants = await new Promise<boolean>((resolve) => {
      new ConfirmModal(
        this.app,
        {
          title: "Save a recovery key?",
          body: [
            "Your vault key has just been created. A recovery key unlocks this vault " +
              "WITHOUT the passphrase, and it is the only way back in if you forget it.",
            "It takes a moment now. Later, the alternative is Reset encryption, which " +
              "keeps only what this device can still read.",
            "You can always get it afterwards from Settings → Obsync → Recovery key.",
          ],
          confirmText: "Show recovery key",
          cancelText: "Not now",
          destructive: false,
        },
        resolve
      ).open();
    });
    if (!wants) return;
    await this.showRecoveryKey();
  }

  /** Reveal the vault key once, formatted for writing down. Never persisted by us. */
  async showRecoveryKey() {
    if (this.engine.isLocked()) {
      new Notice("Obsync: unlock the vault first — the recovery key is the vault key.");
      return;
    }
    const formatted = await formatRecoveryKey(this.session.get().data);
    new RecoveryKeyModal(this.app, formatted).open();
  }

  async resetEncryption() {
    const confirmed = await new Promise<boolean>((resolve) => {
      new ConfirmModal(
        this.app,
        {
          title: "Reset encryption?",
          body: [
            "This replaces the vault's encryption with a new key, using THIS device's " +
              "files as the new source of truth. Use it only if the passphrase and the " +
              "recovery key are both lost.",
            "Your other devices will ask for the new passphrase, then re-upload any " +
              "changes of their own that had not synced yet. Anything else on them is " +
              "replaced by this device's version — including a note they had already " +
              "synced, if this device holds a different copy of it.",
            "Anything that exists ONLY on the remote — encrypted, with no device holding " +
              "a readable copy — becomes permanently unreadable. That is unavoidable: " +
              "without the old key nothing can decrypt it.",
            "The old passphrase and the old recovery key stop working immediately.",
          ],
          confirmText: "Reset encryption",
        },
        resolve
      ).open();
    });
    if (!confirmed) return;

    const next = await this.askNewPassphrase();
    if (next === null) return;

    const notice = new Notice("Obsync: re-encrypting vault…", 0);
    try {
      const { reEncrypted } = await this.engine.resetEncryption(next, (done, total) => {
        notice.setMessage(`Obsync: re-encrypting ${done}/${total}…`);
      });
      notice.hide();
      new Notice(`Obsync: encryption reset — ${reEncrypted} note(s) re-encrypted and pushed.`);
      await this.showRecoveryKey();
    } catch (e) {
      notice.hide();
      new Notice(`Obsync: ${describeError(e, [this.settings.authToken])}`);
    }
  }

  /**
   * After a recovery-key unlock, offer to set a passphrase. This is the point of the
   * feature — the complete forgot-my-passphrase recovery, with no note touched — so it
   * is one click, offered rather than forced.
   *
   * Driven from `onStatus`, i.e. once per status change, and made idempotent here
   * rather than at the call site. It used to be invoked from exactly one place — after
   * `startupSync()` — so a recovery-key unlock triggered by "Sync now" or by app resume
   * silently produced no offer, which is very likely the moment a user actually reaches
   * for their recovery key. There are five manual-sync call sites; hooking the single
   * status callback is what stops a sixth from missing it.
   */
  offerPassphraseAfterRecovery() {
    if (!this.session.wasOpenedWithRecoveryKey()) {
      // Locked again, or opened with a passphrase: re-arm so the NEXT recovery unlock
      // still gets its offer.
      this.recoveryOfferShown = false;
      return;
    }
    // The flag stays true for the whole session, so without this the offer would
    // reappear after every sync rather than once per recovery unlock.
    if (this.recoveryOfferShown) return;
    this.recoveryOfferShown = true;

    const notice = new Notice("Obsync: unlocked with your recovery key. Set a new passphrase?", 15000);
    notice.noticeEl.addClass("obsync-clickable");
    notice.noticeEl.addEventListener("click", () => {
      notice.hide();
      void this.changePassphrase();
    });
  }

  async compactHistory() {
    // Manual only, and irreversible on the remote: always confirm first.
    const confirmed = await new Promise<boolean>((resolve) => {
      new ConfirmModal(
        this.app,
        {
          title: "Compact history?",
          body: [
            "This replaces the entire history in the remote repository with a single " +
              "commit holding the current encrypted contents. Older versions of your " +
              "notes stop being recoverable from the remote.",
            "Every other device will detect the rewrite on its next sync and re-download " +
              "the vault. Nothing is lost — unsynced edits on those devices are pushed " +
              "back on top — but the next sync there will be slow.",
            "One thing can come back: if you deleted a note on another device and that " +
              "device has not synced yet, the deletion is lost and the note reappears. " +
              "The history that recorded it is what this replaces. Delete it again after.",
            "Sync your other devices first if any of them have unpushed changes.",
          ],
          confirmText: "Compact history",
        },
        resolve
      ).open();
    });
    if (!confirmed) return;

    try {
      const oid = await this.engine.compactHistory();
      new Notice(`Obsync: history compacted to a single commit (${oid.slice(0, 8)}).`);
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

  ask(options: { create: boolean; retry: boolean; badRecoveryKey?: boolean }): Promise<string | null> {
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
    private options: {
      create: boolean;
      retry: boolean;
      badRecoveryKey?: boolean;
      /**
       * Replacing a passphrase that already works, rather than choosing the first one.
       * The two need different copy: first-run warns that a forgotten passphrase makes
       * the notes unreadable, which is both untrue and alarming when you are simply
       * rotating one — and it omits what a change actually does.
       */
      changing?: boolean;
    },
    private resolve: (value: string | null) => void
  ) {
    super(app);
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("obsync-passphrase-modal");

    contentEl.createEl("h2", {
      text: this.options.changing
        ? "Change your Obsync passphrase"
        : this.options.create
          ? "Set your Obsync passphrase"
          : "Enter your Obsync passphrase",
    });

    if (this.options.changing) {
      contentEl.createEl("p", {
        text:
          "This replaces the passphrase that unlocks your vault key. No note is " +
          "re-encrypted, so it takes effect immediately. Your other devices will ask " +
          "for the new passphrase the next time they unlock. Any recovery key you have " +
          "written down still works — it is the vault key itself, which does not change.",
      });
      contentEl.createEl("p", {
        text:
          "This does NOT protect your data if the old passphrase and a copy of the " +
          "repository were both compromised: whoever had both already holds the vault " +
          "key, and it still decrypts everything, including notes you push afterwards.",
      });
    } else if (this.options.create) {
      contentEl.createEl("p", {
        text:
          "This passphrase protects the key that encrypts every note before it leaves " +
          "this device. It is never stored or sent anywhere, and it cannot be recovered — " +
          "if you forget it, the synced notes are unreadable. You will type this same " +
          "passphrase on every device. Use a long passphrase of several random words.",
      });
    }
    if (this.options.badRecoveryKey) {
      // The checksum PROVES this is a mistyped key rather than a wrong one, so say so.
      const warning = contentEl.createEl("p", {
        text:
          "That recovery key has a typo — the checksum does not match. Check for " +
          "swapped or missing characters and try again.",
      });
      warning.addClass("obsync-error");
    } else if (this.options.retry) {
      // Deliberately not "wrong passphrase". The most likely cause is that it WAS
      // correct and someone changed it on another device; accusing the user of a typo
      // sends them re-typing a passphrase that will never work again.
      const warning = contentEl.createEl("p", {
        text:
          "That passphrase does not match the current vault key. It may have been " +
          "changed on another device — try the new one, or your recovery key.",
      });
      warning.addClass("obsync-error");
    }
    if (!this.options.create) {
      contentEl.createEl("p", {
        text: "You can enter your recovery key here instead of the passphrase.",
      });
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
          .setButtonText(
            this.options.changing ? "Change passphrase" : this.options.create ? "Set passphrase" : "Unlock"
          )
          .setCta()
          .onClick(() => this.submit())
      )
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.close()));
  }

  private async showStrength(target: HTMLElement) {
    const typed = this.value;
    if (!typed) {
      target.setText("");
      return;
    }
    const strength = await scorePassphrase(typed);
    // The first call loads the dictionaries, so a later keystroke can resolve first.
    // Drop a stale result rather than flicker an answer for text already replaced.
    if (this.value !== typed) return;
    target.setText(describeStrength(strength));
    target.toggleClass("obsync-strength-ok", strength.meetsRequirement);
  }

  private async submit() {
    if (!this.value) return;

    if (this.options.create) {
      // Unchanged gate: score must reach MIN_PASSPHRASE_SCORE. Only the lookup is async.
      if (!(await scorePassphrase(this.value)).meetsRequirement) {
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

/**
 * Confirmation for an irreversible, remote-rewriting action. Defaults to Cancel, and
 * dismissing without choosing resolves false — a destructive action must never happen
 * because someone tapped outside the dialog.
 */
class ConfirmModal extends Modal {
  private settled = false;

  constructor(
    app: App,
    private options: {
      title: string;
      body: string[];
      confirmText: string;
      cancelText?: string;
      /**
       * Default true: the destructive actions this modal was built for (compact, reset)
       * want the warning styling on Confirm and the CTA on Cancel, so the safe choice is
       * the emphasised one. A prompt that OFFERS something safe needs that inverted, or
       * the button styling argues against the action the dialog is recommending.
       */
      destructive?: boolean;
    },
    private resolve: (confirmed: boolean) => void
  ) {
    super(app);
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: this.options.title });
    for (const paragraph of this.options.body) contentEl.createEl("p", { text: paragraph });

    const destructive = this.options.destructive !== false;
    new Setting(contentEl)
      .addButton((b) => {
        b.setButtonText(this.options.confirmText).onClick(() => this.finish(true));
        return destructive ? b.setWarning() : b.setCta();
      })
      .addButton((b) => {
        b.setButtonText(this.options.cancelText ?? "Cancel").onClick(() => this.finish(false));
        return destructive ? b.setCta() : b;
      });
  }

  private finish(confirmed: boolean) {
    this.settled = true;
    this.resolve(confirmed);
    this.close();
  }

  onClose() {
    if (!this.settled) this.resolve(false);
  }
}

/**
 * Shows the recovery key once. The plugin never stores it: it is derived from the
 * in-memory vault key on demand and exists only in this modal and wherever the user
 * puts it.
 */
class RecoveryKeyModal extends Modal {
  constructor(app: App, private formatted: string) {
    super(app);
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("obsync-passphrase-modal");
    contentEl.createEl("h2", { text: "Your recovery key" });
    contentEl.createEl("p", {
      text:
        "Store this in your password manager now. It unlocks this vault WITHOUT the " +
        "passphrase, so treat it exactly like the passphrase itself — anyone who has it " +
        "can read every note.",
    });
    contentEl.createEl("p", {
      text:
        "Obsync does not keep a copy. If you lose both this key and the passphrase, the " +
        "only way back is Reset encryption, which discards anything only the remote holds.",
    });

    const box = contentEl.createEl("pre", { text: this.formatted });
    box.addClass("obsync-recovery-key");

    new Setting(contentEl)
      .addButton((b) =>
        b
          .setButtonText("Copy to clipboard")
          .setCta()
          .onClick(async () => {
            await navigator.clipboard.writeText(this.formatted);
            new Notice("Obsync: recovery key copied. Paste it somewhere safe now.");
          })
      )
      .addButton((b) => b.setButtonText("I've saved it").onClick(() => this.close()));
  }

  onClose() {
    this.contentEl.empty();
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
