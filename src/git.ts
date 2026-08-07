import * as git from "isomorphic-git";
import webHttp from "isomorphic-git/http/web";
import type { HttpClient } from "isomorphic-git";
import type { DataAdapter } from "obsidian";
import { VAULT_KEY_PATH, type VaultKeyStore } from "./crypto";
import { createGitFs } from "./fsAdapter";
import type { ObsyncSettings } from "./settings";

export const SHADOW_DIR = ".obsidian/plugins/obsync/repo";
export const REMOTE = "origin";
/** Used only when the server tells us nothing — i.e. a repo with no commits. */
export const FALLBACK_BRANCH = "main";

export type ChangeType = "add" | "modify" | "delete";
export interface TreeChange {
  path: string;
  type: ChangeType;
}

/**
 * Thin wrapper over isomorphic-git bound to the shadow dir + fs adapter.
 * All remotes HTTPS; auth via onAuth: () => ({ username: settings.authToken }).
 * http client: isomorphic-git/http/web. Pass settings.corsProxy when set (M3).
 *
 * Takes its adapter and a settings getter rather than the plugin so it can be
 * driven by an in-memory adapter in tests. Settings arrive via a getter because
 * the user can change the remote or token while the plugin is running.
 */
export class GitRepo {
  private fs: ReturnType<typeof createGitFs>;
  private dir = "/";

  private cachedBranch: string | null = null;

  /**
   * `http` is injected because the plugin must use Obsidian's requestUrl (the browser
   * fetch client is blocked by CORS inside Obsidian — see src/http.ts). Tests and the
   * live-remote script run under Node, where the web client is fine.
   */
  constructor(
    private adapter: DataAdapter,
    private getSettings: () => ObsyncSettings,
    private http: HttpClient = webHttp
  ) {
    this.fs = createGitFs(adapter, SHADOW_DIR);
  }

  /** GitHub fine-grained PATs authenticate as the username over HTTPS Basic. */
  private onAuth = () => ({ username: this.getSettings().authToken });

  private get common() {
    return { fs: this.fs, dir: this.dir };
  }

  private get network() {
    const settings = this.getSettings();
    return {
      ...this.common,
      http: this.http,
      remote: REMOTE,
      onAuth: this.onAuth,
      ...(settings.corsProxy ? { corsProxy: settings.corsProxy } : {}),
    };
  }

  /**
   * The branch to sync. Resolved from the server's symbolic HEAD rather than assumed,
   * because a repo whose default is `master` (or anything else) would otherwise sync
   * silently into a branch nobody looks at.
   *
   * The configured defaultBranch is only a fallback for a repo with no commits, and a
   * failed lookup is never cached, so going online later still resolves the truth.
   */
  async branchName(): Promise<string> {
    if (this.cachedBranch) return this.cachedBranch;

    const settings = this.getSettings();
    const fallback = settings.defaultBranch?.trim() || FALLBACK_BRANCH;
    if (!settings.repoUrl) return fallback;

    try {
      const refs = await git.listServerRefs({
        http: this.http,
        url: settings.repoUrl,
        onAuth: this.onAuth,
        ...(settings.corsProxy ? { corsProxy: settings.corsProxy } : {}),
        symrefs: true,
        protocolVersion: 2,
      });
      const head = refs.find((ref) => ref.ref === "HEAD");
      const target = head?.target;
      if (target?.startsWith("refs/heads/")) {
        this.cachedBranch = target.slice("refs/heads/".length);
        return this.cachedBranch;
      }
    } catch {
      // Offline, unauthorised, or a server that advertises no HEAD. Fall back without
      // caching so a later attempt can still learn the real name.
    }
    return fallback;
  }

  /** Forget the resolved branch, e.g. after the remote URL changes. */
  resetBranchCache(): void {
    this.cachedBranch = null;
  }

  private author() {
    const { deviceName } = this.getSettings();
    return { name: deviceName || "obsync", email: "obsync@localhost" };
  }

  /**
   * Prepare the shadow repo. Deliberately init + fetch rather than clone: the
   * first-run case is an empty private repo, which clone cannot handle, and this
   * path is identical whether the remote has commits or not. We never rely on git
   * history — merges resolve at the plaintext level and always converge to a single
   * commit — so there is nothing lost by not having a full clone.
   */
  async ensureCloned(): Promise<void> {
    await this.ensureShadowDir();
    const branch = await this.branchName();

    if (!(await this.adapter.exists(`${SHADOW_DIR}/.git`))) {
      await git.init({ ...this.common, defaultBranch: branch });
    } else if ((await this.headOid()) === null) {
      // Repo exists but has no commits — it may have been initialised offline under
      // the fallback name before we learned the server's. Safe to repoint HEAD.
      const current = await git.currentBranch({ ...this.common });
      if (current !== branch) {
        await git.writeRef({
          ...this.common,
          ref: "HEAD",
          value: `refs/heads/${branch}`,
          symbolic: true,
          force: true,
        });
      }
    }

    const { repoUrl } = this.getSettings();
    if (repoUrl) {
      await git.addRemote({ ...this.common, remote: REMOTE, url: repoUrl, force: true });
    }
  }

  /**
   * Fetch origin/<branch>. Resolves null when the remote exists but has no commits.
   *
   * Against GitHub, fetching an empty repo does NOT throw — the server advertises no
   * refs and fetch simply returns, leaving the tracking ref unresolved. That was
   * verified live, which retired an earlier heuristic that pattern-matched error
   * messages for "empty". The catch below survives only for servers that DO throw
   * (Gitea and Forgejo are untested here), and it decides structurally by asking the
   * server whether it advertises any refs at all, rather than guessing from a string.
   */
  async fetchRemote(): Promise<{ remoteOid: string | null; remoteMoved: boolean }> {
    const branch = await this.branchName();
    const before = await this.remoteTrackingOid();
    try {
      await git.fetch({ ...this.network, ref: branch, singleBranch: true, tags: false });
    } catch (e) {
      if (await this.remoteHasNoRefs()) return { remoteOid: null, remoteMoved: false };
      throw e;
    }
    const after = await this.remoteTrackingOid();
    return { remoteOid: after, remoteMoved: after !== null && after !== before };
  }

  /** True when the server advertises no refs at all, i.e. the repo has no commits. */
  private async remoteHasNoRefs(): Promise<boolean> {
    const settings = this.getSettings();
    if (!settings.repoUrl) return false;
    try {
      const refs = await git.listServerRefs({
        http: this.http,
        url: settings.repoUrl,
        onAuth: this.onAuth,
        ...(settings.corsProxy ? { corsProxy: settings.corsProxy } : {}),
        protocolVersion: 2,
      });
      return refs.length === 0;
    } catch {
      // Could not ask, so cannot claim the remote is empty. Let the original error stand.
      return false;
    }
  }

  /** oid of refs/remotes/origin/BRANCH, or null before the first successful fetch. */
  async remoteTrackingOid(): Promise<string | null> {
    return this.tryResolve(`refs/remotes/${REMOTE}/${await this.branchName()}`);
  }

  async headOid(): Promise<string | null> {
    return this.tryResolve("HEAD");
  }

  private async tryResolve(ref: string): Promise<string | null> {
    try {
      return await git.resolveRef({ ...this.common, ref });
    } catch {
      return null;
    }
  }

  /** True when `ancestor` is reachable from `descendant`. */
  async isAncestor(ancestor: string, descendant: string): Promise<boolean> {
    if (ancestor === descendant) return true;
    try {
      return await git.isDescendent({ ...this.common, oid: descendant, ancestor, depth: -1 });
    } catch {
      return false;
    }
  }

  /**
   * Move the branch onto the remote tip when we have nothing of our own to keep.
   * Returns false when local and remote have diverged, which is the caller's cue to
   * merge at the plaintext level.
   */
  async fastForwardIfPossible(): Promise<boolean> {
    const remoteOid = await this.remoteTrackingOid();
    if (!remoteOid) return false;

    const localOid = await this.headOid();
    if (localOid === remoteOid) return true;
    if (localOid !== null && !(await this.isAncestor(localOid, remoteOid))) return false;

    const branch = await this.branchName();
    await git.writeRef({ ...this.common, ref: `refs/heads/${branch}`, value: remoteOid, force: true });
    await git.checkout({ ...this.common, ref: branch, force: true });
    return true;
  }

  /** Best common ancestor of two commits, or null when they share no history. */
  async findMergeBase(a: string, b: string): Promise<string | null> {
    try {
      const bases = await git.findMergeBase({ ...this.common, oids: [a, b] });
      return bases[0] ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Move the branch onto `oid` and make the working tree match, discarding local
   * commits. Safe only because the vault — not git history — holds our side of the
   * content; the caller re-encrypts from the vault immediately afterwards.
   */
  async resetTo(oid: string): Promise<void> {
    const branch = await this.branchName();
    await git.writeRef({ ...this.common, ref: `refs/heads/${branch}`, value: oid, force: true });
    await git.checkout({ ...this.common, ref: branch, force: true });
  }

  /**
   * The wrapped master key, read from the remote tip when we have one so a second
   * device unwraps what the vault was actually created with, not its own empty repo.
   */
  vaultKeyStore(): VaultKeyStore {
    return {
      read: async () => {
        const remoteOid = await this.remoteTrackingOid();
        if (remoteOid) {
          const fromRemote = await this.readBlobIfPresent(VAULT_KEY_PATH, remoteOid);
          if (fromRemote) return fromRemote;
        }
        return this.readBlobIfPresent(VAULT_KEY_PATH);
      },
      write: async (blob) => {
        await this.writeWorkingFile(VAULT_KEY_PATH, blob);
      },
    };
  }

  /** Paths that differ between two commits. `from` null means "everything in `to`". */
  async diffTrees(from: string | null, to: string): Promise<TreeChange[]> {
    if (!from) {
      const paths = await git.listFiles({ ...this.common, ref: to });
      return paths.map((path) => ({ path, type: "add" as const }));
    }

    const changes: TreeChange[] = [];
    await git.walk({
      ...this.common,
      trees: [git.TREE({ ref: from }), git.TREE({ ref: to })],
      map: async (filepath, entries) => {
        if (filepath === ".") return;
        const [before, after] = entries ?? [];
        // Directories carry no content of their own; the walk descends into them.
        if ((await before?.type()) === "tree" || (await after?.type()) === "tree") return;

        const beforeOid = await before?.oid();
        const afterOid = await after?.oid();
        if (beforeOid === afterOid) return;

        if (!beforeOid) changes.push({ path: filepath, type: "add" });
        else if (!afterOid) changes.push({ path: filepath, type: "delete" });
        else changes.push({ path: filepath, type: "modify" });
      },
    });
    return changes;
  }

  /** Read a path out of a commit. Throws if absent — use readBlobIfPresent to test. */
  async readBlob(path: string, ref = "HEAD"): Promise<Uint8Array> {
    const oid = await git.resolveRef({ ...this.common, ref });
    const { blob } = await git.readBlob({ ...this.common, oid, filepath: path });
    return blob;
  }

  async readBlobIfPresent(path: string, ref = "HEAD"): Promise<Uint8Array | null> {
    try {
      return await this.readBlob(path, ref);
    } catch {
      return null;
    }
  }

  async writeWorkingFile(path: string, data: Uint8Array): Promise<void> {
    const slash = path.lastIndexOf("/");
    if (slash !== -1) await this.ensureDirIn(path.slice(0, slash));
    await this.fs.promises.writeFile(path, data);
  }

  async deleteWorkingFile(path: string): Promise<void> {
    try {
      await this.fs.promises.unlink(path);
    } catch {
      // Already absent — the desired end state either way.
    }
  }

  async workingFileExists(path: string): Promise<boolean> {
    return this.adapter.exists(`${SHADOW_DIR}/${path}`);
  }

  /**
   * Author name of a commit, which is the device name that made it — we set
   * author.name from settings.deviceName. Used to label conflict files with the
   * device the incoming version actually came from.
   */
  async commitAuthorName(oid: string): Promise<string | null> {
    try {
      const { commit } = await git.readCommit({ ...this.common, oid });
      return commit.author?.name || null;
    } catch {
      return null;
    }
  }

  /** Every path tracked at HEAD. Empty when there are no commits. */
  async listTrackedFiles(ref = "HEAD"): Promise<string[]> {
    try {
      return await git.listFiles({ ...this.common, ref });
    } catch {
      return [];
    }
  }

  /**
   * Stage every difference between the working tree and HEAD, then make ONE commit.
   * Returns null when there was nothing to commit.
   */
  async commitAll(message: string): Promise<string | null> {
    const status = await git.statusMatrix({ ...this.common });
    let staged = 0;

    for (const [filepath, head, workdir] of status) {
      if (workdir === 0) {
        if (head !== 0) {
          await git.remove({ ...this.common, filepath });
          staged++;
        }
        continue;
      }
      // 1/1 in the head/workdir columns means identical to HEAD; nothing to stage.
      if (head === 1 && workdir === 1) continue;
      await git.add({ ...this.common, filepath });
      staged++;
    }

    if (staged === 0) return null;
    return git.commit({ ...this.common, message, author: this.author() });
  }

  async push(force = false): Promise<void> {
    const result = await git.push({ ...this.network, ref: await this.branchName(), force });
    if (result.error) throw new Error(`Push rejected: ${result.error}`);
  }

  /** M4. Squash all history into a single commit and force-push. */
  async squashAllHistory(): Promise<void> {
    throw new Error("Compact history is not implemented yet (M4)");
  }

  private async ensureShadowDir(): Promise<void> {
    const segments = SHADOW_DIR.split("/").filter(Boolean);
    for (let i = 1; i <= segments.length; i++) {
      const partial = segments.slice(0, i).join("/");
      if (!(await this.adapter.exists(partial))) await this.adapter.mkdir(partial);
    }
  }

  /** Create a directory inside the shadow repo, parents first. */
  private async ensureDirIn(relativeDir: string): Promise<void> {
    const segments = relativeDir.split("/").filter(Boolean);
    for (let i = 1; i <= segments.length; i++) {
      const partial = segments.slice(0, i).join("/");
      try {
        await this.fs.promises.mkdir(partial);
      } catch {
        // EEXIST, which is the normal case.
      }
    }
  }
}

/** HTTP status from an isomorphic-git error, if it carries one. */
function statusOf(e: unknown): number | null {
  const data = (e as { data?: { statusCode?: unknown } })?.data;
  if (data && typeof data.statusCode === "number") return data.statusCode;
  const response = (e as { response?: { status?: unknown } })?.response;
  if (response && typeof response.status === "number") return response.status;
  return null;
}

/**
 * Turn an auth/visibility failure into advice the user can act on, or null when the
 * error is something else. Tokens expire — the README tells people to pick a short
 * expiry — and the raw messages point at the wrong problem when they do.
 */
export function explainRemoteError(e: unknown): string | null {
  switch (statusOf(e)) {
    case 401:
      return (
        "Authentication failed. Your access token may have expired — generate a new " +
        "one and paste it into Obsync settings."
      );
    case 403:
      // Verified against GitHub: it returns 403 "Write access to repository not
      // granted." even for READ operations when the token cannot see the repo at all,
      // so the message must not send users chasing write permissions.
      return (
        "Access denied. Your access token may have expired, or it may no longer have " +
        "access to this repository. Check that the repository is still in the token's " +
        "access list and that Contents is set to Read and write."
      );
    case 404:
      return (
        "Repository not found, or your access token cannot see it. Check the " +
        "repository URL, and that the repository is listed in the token's repository " +
        "access — a private repository the token cannot see reports 'not found'."
      );
    default:
      return null;
  }
}
