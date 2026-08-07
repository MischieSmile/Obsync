import { beforeEach, describe, expect, it } from "vitest";
import { ObsyncSettingTab, DEFAULT_SETTINGS, type ObsyncSettings } from "../src/settings";
import { recordedSettings, resetRecordedSettings } from "./obsidianStub";

/**
 * The settings tab is wiring, and wiring is where this project keeps getting caught.
 *
 * Most settings are read live at the point of use, so saving them is enough. The ones
 * that are NOT read live have to be applied here, and each was a shipped bug first:
 *
 *  1. debounce / interval were read once at plugin load, so interval 0 could not turn
 *     the safety timer off without a restart (found on Android 2026-08-07);
 *  2. autoLockMinutes was armed only by user activity, so enabling it and walking away
 *     never locked the vault (found on desktop 2026-08-08);
 *  3. the resolved branch is cached per session and `resetBranchCache()` had zero
 *     callers, so pointing at a different repo kept syncing to the PREVIOUS repo's
 *     default branch (found by the sweep that followed 2).
 *
 * "Reload required" is a defensible answer for a setting; silently doing nothing is
 * not. These pin the difference.
 */
describe("settings tab applies changes that are not read live", () => {
  let settings: ObsyncSettings;
  let calls: { saved: number; restartScheduler: number; applyAutoLock: number; resetBranch: number };

  function buildTab() {
    settings = { ...DEFAULT_SETTINGS, repoUrl: "https://example.invalid/first.git" };
    calls = { saved: 0, restartScheduler: 0, applyAutoLock: 0, resetBranch: 0 };
    const plugin = {
      settings,
      saveSettings: async () => {
        calls.saved++;
      },
      engine: {
        restartScheduler: () => {
          calls.restartScheduler++;
        },
        applyAutoLockSetting: () => {
          calls.applyAutoLock++;
        },
      },
      repo: {
        resetBranchCache: () => {
          calls.resetBranch++;
        },
      },
    };
    resetRecordedSettings();
    const tab = new ObsyncSettingTab({} as never, plugin as never);
    tab.display();
    return tab;
  }

  /** Fire the onChange of the row with this exact name, as typing into it would. */
  async function change(name: string, value: unknown) {
    const row = recordedSettings.find((r) => r.name === name);
    if (!row) {
      throw new Error(`no settings row named ${name} — rows: ${recordedSettings.map((r) => r.name).join(", ")}`);
    }
    if (!row.change) throw new Error(`settings row ${name} wired no onChange`);
    await row.change(value);
  }

  beforeEach(() => {
    buildTab();
  });

  it("clears the cached branch when the repository URL changes", async () => {
    await change("Repository URL", "https://example.invalid/second.git");

    expect(settings.repoUrl).toBe("https://example.invalid/second.git");
    expect(calls.resetBranch, "a new repo may have a different default branch").toBe(1);
  });

  it("does NOT clear the cached branch for an unrelated field", async () => {
    // Re-probing the server on every keystroke in an unrelated box would be its own bug.
    await change("Device name", "laptop-b");

    expect(calls.resetBranch).toBe(0);
    expect(calls.applyAutoLock).toBe(0);
    expect(calls.restartScheduler, "timers are cheap to re-arm, so those always run").toBe(1);
  });

  it("does NOT react when the repository URL is re-entered unchanged", async () => {
    await change("Repository URL", "https://example.invalid/first.git");

    expect(calls.resetBranch).toBe(0);
  });

  it("applies auto-lock the moment it is switched on", async () => {
    await change("Auto-lock after (minutes)", "5");

    expect(settings.autoLockMinutes).toBe(5);
    expect(calls.applyAutoLock, "enabling must arm the deadline, not wait for an edit").toBe(1);
  });

  it("applies auto-lock when it is switched off", async () => {
    await change("Auto-lock after (minutes)", "5");
    await change("Auto-lock after (minutes)", "0");

    expect(settings.autoLockMinutes).toBe(0);
    expect(calls.applyAutoLock, "disabling must cancel a pending lock").toBe(2);
  });

  it("does not touch auto-lock when the value is unchanged", async () => {
    await change("Auto-lock after (minutes)", "0"); // already the default

    expect(calls.applyAutoLock).toBe(0);
  });

  it("saves and re-arms the timers for every change", async () => {
    await change("Idle delay (seconds)", "10");
    await change("Safety interval (minutes)", "0");

    expect(settings.debounceSeconds).toBe(10);
    expect(settings.intervalMinutes).toBe(0);
    expect(calls.saved).toBe(2);
    expect(calls.restartScheduler).toBe(2);
  });
});
