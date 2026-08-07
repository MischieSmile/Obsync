import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type ObsyncPlugin from "./main";

export interface ObsyncSettings {
  repoUrl: string;          // HTTPS remote, e.g. https://github.com/user/vault.git
  authToken: string;        // fine-grained PAT; stored in data.json (document risk)
  deviceName: string;       // appears in commit messages
  debounceSeconds: number;  // default 45
  intervalMinutes: number;  // default 5, safety net
  excludedFolders: string[];// never synced; .obsidian always excluded
  trashOnRemoteDelete: boolean; // default true
  autoLockMinutes: number;  // 0 = never
  corsProxy: string;        // optional, for mobile (M3)
  /** Fallback only. The branch is normally resolved from the server's symbolic HEAD. */
  defaultBranch: string;
  /** Verbose diagnostics to the developer console. Never logs note contents. */
  debugLogging: boolean;
  /**
   * Repo URLs the user has been warned about, and accepted, as PUBLIC.
   *
   * Keyed by URL rather than a single boolean so that pointing at a different repo asks
   * again — the acknowledgment is about one repository being public, not about the user
   * having once dismissed a dialog.
   */
  acknowledgedPublicRepos: string[];
}

export const DEFAULT_SETTINGS: ObsyncSettings = {
  repoUrl: "", authToken: "", deviceName: "device",
  debounceSeconds: 45, intervalMinutes: 5,
  excludedFolders: [], trashOnRemoteDelete: true,
  autoLockMinutes: 0, corsProxy: "",
  defaultBranch: "main",
  debugLogging: false,
  acknowledgedPublicRepos: [],
};

/** Parse a number field, falling back to the default rather than storing NaN. */
function toNumber(value: string, fallback: number, min = 0): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}

export class ObsyncSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: ObsyncPlugin) { super(app, plugin); }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const settings = this.plugin.settings;
    // Everything a setting change has to APPLY happens here, in one place.
    //
    // Most settings are read live at the point of use, so saving is enough. Three are
    // not, and each was a bug before it was a rule:
    //  - debounce/interval were read once at plugin load (interval 0 could not turn the
    //    timer off without a restart) -> restartScheduler;
    //  - autoLockMinutes was armed only by user activity, so enabling it and walking
    //    away never locked -> applyAutoLockSetting;
    //  - the resolved branch is cached per session, so pointing at a different repo
    //    kept syncing to the PREVIOUS repo's default branch -> resetBranchCache.
    //
    // The last two react only when their own field changed, so that editing the device
    // name does not silently extend your auto-lock window or force a branch re-probe.
    // `applied` is the state we have already reacted to; each onChange mutates
    // `settings` first and then calls save, so the diff names the field that moved.
    // See the settings-liveness table in CLAUDE.md for the full sweep.
    let applied = { ...settings };
    const save = async () => {
      await this.plugin.saveSettings();
      const autoLockChanged = applied.autoLockMinutes !== settings.autoLockMinutes;
      const repoUrlChanged = applied.repoUrl !== settings.repoUrl;
      applied = { ...settings };

      this.plugin.engine?.restartScheduler();
      if (autoLockChanged) this.plugin.engine?.applyAutoLockSetting();
      if (repoUrlChanged) {
        this.plugin.repo?.resetBranchCache();
        // Catch a public repo here, while the user is still in settings, rather than at
        // the first push. Deliberately not awaited: it is an advisory network probe and
        // must never make the settings field feel stuck.
        void this.plugin.warnIfPublicRepo?.();
      }
    };

    new Setting(containerEl).setName("Remote").setHeading();

    new Setting(containerEl)
      .setName("Repository URL")
      .setDesc("HTTPS URL of a private Git repo. SSH remotes are not supported.")
      .addText((t) =>
        t.setPlaceholder("https://github.com/you/vault.git")
          .setValue(settings.repoUrl)
          .onChange(async (v) => {
            settings.repoUrl = v.trim();
            await save();
          }));

    new Setting(containerEl)
      .setName("Access token")
      .setDesc(
        "GitHub fine-grained personal access token with read/write access to that repo. " +
        "Stored in plain text in this plugin's data.json — anyone with access to your " +
        "vault files can read it. Your notes stay encrypted regardless."
      )
      .addText((t) => {
        t.inputEl.type = "password";
        t.setValue(settings.authToken).onChange(async (v) => {
          settings.authToken = v.trim();
          await save();
        });
      });

    new Setting(containerEl)
      .setName("Device name")
      .setDesc("Identifies this device in commit messages and conflict file names.")
      .addText((t) =>
        t.setPlaceholder("laptop")
          .setValue(settings.deviceName)
          .onChange(async (v) => {
            settings.deviceName = v.trim();
            await save();
          }));

    new Setting(containerEl)
      .setName("CORS proxy")
      .setDesc("Only needed on mobile if requests to the remote are blocked. Leave blank otherwise.")
      .addText((t) =>
        t.setPlaceholder("")
          .setValue(settings.corsProxy)
          .onChange(async (v) => {
            settings.corsProxy = v.trim();
            await save();
          }));

    new Setting(containerEl)
      .setName("Default branch")
      .setDesc(
        "Only used for a repository with no commits yet. Otherwise the branch is taken " +
        "from whatever the server reports as its default."
      )
      .addText((t) =>
        t.setPlaceholder("main")
          .setValue(settings.defaultBranch)
          .onChange(async (v) => {
            settings.defaultBranch = v.trim() || DEFAULT_SETTINGS.defaultBranch;
            await save();
          }));

    new Setting(containerEl).setName("Syncing").setHeading();

    new Setting(containerEl)
      .setName("Idle delay (seconds)")
      .setDesc("How long to wait after you stop typing before syncing.")
      .addText((t) =>
        t.setValue(String(settings.debounceSeconds))
          .onChange(async (v) => {
            settings.debounceSeconds = toNumber(v, DEFAULT_SETTINGS.debounceSeconds, 1);
            await save();
          }));

    new Setting(containerEl)
      .setName("Safety interval (minutes)")
      .setDesc("Sync at least this often even while you keep working. 0 disables it.")
      .addText((t) =>
        t.setValue(String(settings.intervalMinutes))
          .onChange(async (v) => {
            settings.intervalMinutes = toNumber(v, DEFAULT_SETTINGS.intervalMinutes);
            await save();
          }));

    new Setting(containerEl)
      .setName("Excluded folders")
      .setDesc("Comma-separated folder paths that are never synced. .obsidian is always excluded.")
      .addTextArea((t) =>
        t.setPlaceholder("Private, Work/Drafts")
          .setValue(settings.excludedFolders.join(", "))
          .onChange(async (v) => {
            settings.excludedFolders = v.split(",").map((s) => s.trim()).filter(Boolean);
            await save();
          }));

    new Setting(containerEl)
      .setName("Trash notes deleted on other devices")
      .setDesc("Move them to the vault's .trash instead of deleting them outright. Recommended.")
      .addToggle((t) =>
        t.setValue(settings.trashOnRemoteDelete).onChange(async (v) => {
          settings.trashOnRemoteDelete = v;
          await save();
        }));

    new Setting(containerEl).setName("Security").setHeading();

    new Setting(containerEl)
      .setName("Auto-lock after (minutes)")
      .setDesc(
        "Forget the vault key after this much idle time, so the passphrase is needed " +
        "again. Idle means no edits and no manual sync — background syncing does not " +
        "count, and while locked it is silently skipped until you unlock. Unlocking " +
        "re-runs the key derivation, which takes about a second on a phone. " +
        "0 = never lock."
      )
      .addText((t) =>
        t.setValue(String(settings.autoLockMinutes))
          .onChange(async (v) => {
            settings.autoLockMinutes = toNumber(v, DEFAULT_SETTINGS.autoLockMinutes);
            await save();
          }));

    new Setting(containerEl)
      .setName("Debug logging")
      .setDesc(
        "Log each sync decision to the developer console (Ctrl+Shift+I). Records file " +
        "paths, sizes and short hashes — never note contents or your passphrase."
      )
      .addToggle((t) =>
        t.setValue(settings.debugLogging).onChange(async (v) => {
          settings.debugLogging = v;
          await save();
        }));

    new Setting(containerEl).setName("Actions").setHeading();

    new Setting(containerEl)
      .setName("Sync now")
      .setDesc("Run a sync cycle immediately.")
      .addButton((b) => b.setButtonText("Sync now").setCta().onClick(() => this.plugin.engine.requestSync("manual")));

    new Setting(containerEl)
      .setName("Copy debug log")
      .setDesc("Copy the captured diagnostics to the clipboard, ready to paste into a report.")
      .addButton((b) => b.setButtonText("Copy").onClick(() => this.plugin.copyDebugLog()));

    new Setting(containerEl)
      .setName("Lock")
      .setDesc("Forget the passphrase. The next sync will ask for it again.")
      .addButton((b) =>
        b.setButtonText("Lock").onClick(() => {
          this.plugin.session.lock();
          new Notice("Obsync: passphrase forgotten.");
        }));

    new Setting(containerEl).setName("Passphrase and recovery").setHeading();

    new Setting(containerEl)
      .setName("Change passphrase")
      .setDesc(
        "Re-lock the vault key under a new passphrase. Instant — no note is re-encrypted. " +
        "Requires the vault to be unlocked. Other devices will ask for the new passphrase. " +
        "NOTE: this does NOT protect your data if the old passphrase and a copy of the " +
        "repository were both compromised — whoever had both already holds the vault key, " +
        "and it still decrypts everything, including notes pushed afterwards."
      )
      .addButton((b) => b.setButtonText("Change").onClick(() => this.plugin.changePassphrase()));

    new Setting(containerEl)
      .setName("Recovery key")
      .setDesc(
        "Show the vault key in a form you can write down. It unlocks the vault without the " +
        "passphrase, so store it like a password. Shown once per request and never saved by " +
        "Obsync. Requires the vault to be unlocked."
      )
      .addButton((b) => b.setButtonText("Show").onClick(() => this.plugin.showRecoveryKey()));

    new Setting(containerEl)
      .setName("Reset encryption")
      .setDesc(
        "Last resort when the passphrase AND the recovery key are lost. Re-encrypts this " +
        "device's notes under a brand-new key and replaces the remote history. This device " +
        "becomes the source of truth: other devices re-upload changes they had not synced " +
        "yet, but anything else on them is replaced by this device's version. Anything that " +
        "exists only on the remote, with no device holding a readable copy, is lost permanently."
      )
      .addButton((b) => b.setButtonText("Reset").setWarning().onClick(() => this.plugin.resetEncryption()));

    new Setting(containerEl)
      .setName("Compact history")
      .setDesc(
        "Replace the remote history with a single commit holding the current encrypted " +
        "contents. Other devices re-download the vault on their next sync."
      )
      .addButton((b) => b.setButtonText("Compact").setWarning().onClick(() => this.plugin.compactHistory()));
  }
}
