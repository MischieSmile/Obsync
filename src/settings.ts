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
}

export const DEFAULT_SETTINGS: ObsyncSettings = {
  repoUrl: "", authToken: "", deviceName: "device",
  debounceSeconds: 45, intervalMinutes: 5,
  excludedFolders: [], trashOnRemoteDelete: true,
  autoLockMinutes: 0, corsProxy: "",
  defaultBranch: "main",
  debugLogging: false,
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
    const save = () => this.plugin.saveSettings();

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
      .setDesc("Forget the passphrase after this much idle time. 0 keeps it until Obsidian closes.")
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

    // M4, deliberately absent rather than present-and-broken:
    //  - Change passphrase: re-wrap the master key, O(1). Its UI must say plainly that
    //    it does NOT protect data if the old passphrase AND the repo were both
    //    compromised — that attacker already holds the master key.
    //  - Rekey vault: new master key + re-encrypt everything. The compromise response.
    //  - Compact history: squash + force-push.
  }
}
