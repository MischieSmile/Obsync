import { App, PluginSettingTab, Setting } from "obsidian";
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
}

export const DEFAULT_SETTINGS: ObsyncSettings = {
  repoUrl: "", authToken: "", deviceName: "device",
  debounceSeconds: 45, intervalMinutes: 5,
  excludedFolders: [], trashOnRemoteDelete: true,
  autoLockMinutes: 0, corsProxy: "",
};

export class ObsyncSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: ObsyncPlugin) { super(app, plugin); }
  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    // TODO: Settings UI per CLAUDE.md "Settings surface":
    //  - text fields: repoUrl, authToken (password-style input), deviceName, corsProxy
    //  - numbers/toggles: debounceSeconds, intervalMinutes, trashOnRemoteDelete, autoLockMinutes
    //  - excludedFolders (comma-separated or list editor)
    //  - action buttons: "Sync now", "Set/Change passphrase" (zxcvbn meter, score >= 3),
    //    "Compact history" (confirm dialog: squashes all history + force-push)
    new Setting(containerEl).setName("Repository URL").addText((t) =>
      t.setValue(this.plugin.settings.repoUrl).onChange(async (v) => {
        this.plugin.settings.repoUrl = v.trim();
        await this.plugin.saveSettings();
      }));
  }
}
