import type ObsyncPlugin from "./main";

export const SHADOW_DIR = ".obsidian/plugins/obsync/repo";

/**
 * Thin wrapper over isomorphic-git bound to the shadow dir + fs adapter.
 * All remotes HTTPS; auth via onAuth: () => ({ username: settings.authToken }).
 * http client: isomorphic-git/http/web. Pass settings.corsProxy when set (M3).
 */
export class GitRepo {
  constructor(private plugin: ObsyncPlugin) {}
  async ensureCloned(): Promise<void> { /* TODO clone if shadow dir empty (shallow: depth 1) */ }
  async fetchRemote(): Promise<{ remoteMoved: boolean }> { /* TODO fetch + compare heads */ return { remoteMoved: false }; }
  async fastForwardIfPossible(): Promise<boolean> { /* TODO */ return false; }
  async listChangedSinceLastSync(): Promise<string[]> { /* TODO diff trees */ return []; }
  async readBlob(path: string): Promise<Uint8Array> { /* TODO from HEAD */ throw new Error("ni"); }
  async writeWorkingFile(path: string, data: Uint8Array): Promise<void> { /* TODO */ }
  async deleteWorkingFile(path: string): Promise<void> { /* TODO */ }
  async commitAll(message: string): Promise<void> { /* TODO add -A + commit */ }
  async push(force = false): Promise<void> { /* TODO */ }
  async squashAllHistory(): Promise<void> { /* TODO single commit + force push (compact history) */ }
}
