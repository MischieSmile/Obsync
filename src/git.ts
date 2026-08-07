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

/**
 * Files staged per `git.add` call. Small enough that the heartbeat between chunks stays
 * frequent (~4 s at the measured throughput), large enough that the index is rewritten
 * a handful of times rather than once per file.
 */
export const STAGE_CHUNK = 64;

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
/**
 * Where a commit's time actually went. Logged each cycle, because the 2026-08-07 device
 * profile found the cost was somewhere non-obvious: `statusMatrix` walking and hashing
 * the whole working tree, not the encryption or the tree build.
 */
export interface CommitStats {
  /** Paths statusMatrix examined — the whole tree, or just the scoped set. */
  scanned: number;
  staged: number;
  /** statusMatrix: the read-and-hash walk. */
  walkMs: number;
  /** The add/remove loop. */
  stageMs: number;
  /** git.commit: tree building and object writes. */
  commitMs: number;
  /** True when the caller scoped staging to the hash index's changed set. */
  scoped: boolean;
}

export class GitRepo {
  /** Profile of the most recent commitAll. Read by the sync engine for the debug log. */
  lastCommitStats: CommitStats | null = null;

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

  /** Commit subject line. Counterpart to commitAuthorName; used for diagnostics. */
  async commitMessage(oid: string): Promise<string | null> {
    try {
      const { commit } = await git.readCommit({ ...this.common, oid });
      return commit.message.trim();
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
  /**
   * Stage and commit. `changedPaths` scopes staging to the repo paths the caller knows
   * can differ from HEAD; omit (or pass null) for a full working-tree walk.
   *
   * A scoped caller MUST include every path it may have written, not just notes —
   * `.vault-key.gpg` is written through vaultKeyStore and would otherwise never be
   * committed on a first sync, leaving other devices unable to unlock.
   */
  async commitAll(
    message: string,
    changedPaths?: readonly string[] | null,
    onProgress?: () => void
  ): Promise<string | null> {
    const staged = await this.stageWorkingTree(changedPaths, onProgress);
    if (staged === 0) return null;
    const started = Date.now();
    const oid = await git.commit({ ...this.common, message, author: this.author() });
    if (this.lastCommitStats) this.lastCommitStats.commitMs = Date.now() - started;
    return oid;
  }

  /**
   * Bring the index in line with the working tree. Returns how many paths changed.
   *
   * `changedPaths` is the caller's hash-index verdict: the exact set of repo paths that
   * can possibly differ from HEAD. When supplied, `statusMatrix` is scoped to just
   * those paths. That matters a lot — see lastCommitStats and CLAUDE.md's cycle
   * profile: an unscoped statusMatrix walks and SHA-1s EVERY file in the working tree,
   * so on a 300-note vault it dominated the cycle even when one note had changed.
   * Passing null keeps the old full-scan behaviour, which is still what a rewrite or a
   * rekey wants.
   *
   * ## Scoped staging must NOT re-litigate the caller's verdict
   *
   * In scoped mode every present path is added unconditionally, rather than being
   * filtered by statusMatrix's head/workdir columns first. This is load-bearing, not
   * belt-and-braces.
   *
   * isomorphic-git decides "unchanged" with `compareStats`, which compares size and
   * mtime **truncated to whole seconds** — the nanosecond fields are normalised and
   * then never looked at — and it implements none of real git's racy-clean re-check.
   * So two writes to one path inside the same second, at the same size, are invisible
   * to it: it hands back the index's oid without ever reading the file.
   *
   * The sync cycle produces exactly that pattern on a conflict. It checks the remote
   * blob out into the shadow tree, then re-encrypts the local version over the same
   * path milliseconds later, and encryption is size-stable. Measured live on
   * 2026-08-07: both writes 124 bytes, `.648` and `.649` of the same second. The local
   * edit was never staged, the remote kept the other device's version, and because the
   * hash index had already marked the note synced nothing ever retried — the next
   * remote edit resolved as remote-wins and destroyed it.
   *
   * The caller derived `changedPaths` from PLAINTEXT hashes, which is the authoritative
   * answer. Asking a stat comparison to second-guess it can only ever produce a false
   * negative, and a false negative here silently loses a note. `git.add` always reads
   * and re-hashes, so forcing the add is what makes staging honest.
   *
   * The cost of forcing it is re-hashing a handful of small files that turn out to be
   * unchanged; `staged` is therefore recounted from the index afterwards so an idle
   * cycle still commits nothing.
   */
  private async stageWorkingTree(
    changedPaths?: readonly string[] | null,
    onProgress?: () => void
  ): Promise<number> {
    // One cache shared by every call below. isomorphic-git otherwise re-reads and
    // re-parses .git/index on each operation, which through the fs adapter is the
    // expensive part. Scoped to this invocation rather than the repo's lifetime, so a
    // stale cache can never outlive the staging it was built for.
    const cache = {};
    const walkStarted = Date.now();
    const status =
      changedPaths == null
        ? await git.statusMatrix({ ...this.common, cache })
        : await git.statusMatrix({ ...this.common, cache, filepaths: [...changedPaths] });
    const walkMs = Date.now() - walkStarted;
    onProgress?.();

    const scoped = changedPaths != null;
    const stageStarted = Date.now();
    const toAdd: string[] = [];
    const toRemove: string[] = [];
    for (const [filepath, head, workdir] of status) {
      // Absence is the one thing the stat shortcut cannot get wrong, so the workdir
      // column is still trustworthy for telling a deletion from a write.
      if (workdir === 0) {
        if (head !== 0) toRemove.push(filepath);
        continue;
      }
      // 1/1 in the head/workdir columns means identical to HEAD. Honour that only in
      // full-scan mode; in scoped mode it is exactly the verdict we must not trust.
      if (!scoped && head === 1 && workdir === 1) continue;
      toAdd.push(filepath);
    }

    // Batched adds rather than one call per file. Measured on device 2026-08-07:
    // per-file adds cost ~240 ms each on a 300-note vault — 72 s of a 111 s cycle —
    // because every call rewrote the whole index. Batching collapses that to one index
    // write per chunk. `git.add` takes string | string[]; `git.remove` does not, but
    // deletions are rare enough that the loop is fine.
    //
    // CHUNKED rather than one giant call, so `onProgress` can fire between chunks.
    // A single call would be marginally faster but would run for tens of seconds with
    // no heartbeat, and the supersession logic reaps cycles that stop making progress —
    // a healthy initial sync must never look stalled. Correctness of the heartbeat wins
    // over the last few percent of throughput.
    for (let i = 0; i < toAdd.length; i += STAGE_CHUNK) {
      await git.add({ ...this.common, cache, filepath: toAdd.slice(i, i + STAGE_CHUNK) });
      onProgress?.();
    }
    for (const filepath of toRemove) {
      await git.remove({ ...this.common, cache, filepath });
      onProgress?.();
    }

    // In full-scan mode statusMatrix already filtered to real differences, so the
    // counts are the answer. In scoped mode they are not: every present path was added
    // whether or not it differed, so ask the INDEX what actually changed relative to
    // HEAD. Without this an idle cycle — which always names .vault-key.gpg — would
    // commit and push an identical tree every time.
    //
    // Only the stage column is consulted. It was just written by git.add from the file
    // contents, so unlike the workdir column it cannot be stale. The shared cache means
    // this re-reads the in-memory index rather than the fs adapter.
    const staged = scoped
      ? (await git.statusMatrix({ ...this.common, cache, filepaths: [...changedPaths!] })).filter(
          ([, head, , stage]) => (head === 0 ? stage !== 0 : stage !== 1)
        ).length
      : toAdd.length + toRemove.length;

    this.lastCommitStats = {
      scanned: status.length,
      staged,
      walkMs,
      stageMs: Date.now() - stageStarted,
      commitMs: 0,
      scoped,
    };
    return staged;
  }

  async push(force = false): Promise<void> {
    const result = await git.push({ ...this.network, ref: await this.branchName(), force });
    if (result.error) throw new Error(`Push rejected: ${result.error}`);
  }

  /**
   * Replace ALL history with one root commit holding the current working tree, then
   * force-push. Returns the new commit oid.
   *
   * Force-pushing a root commit is what actually removes the old blobs from the
   * remote's history — a normal commit on top would leave every previous version
   * readable, which is why this shape (not "commit a squashed tree on top") is the one
   * that matters.
   *
   * **Reusable primitive, deliberately.** "Compact history" calls it as-is. "Rekey
   * vault" (post-release) is the second caller: it will re-encrypt the whole working
   * tree under a new master key FIRST and then needs exactly this squash+force-push to
   * retire the old ciphertext. So this makes no compact-specific assumptions — it
   * commits whatever is in the shadow working tree and takes the message from the
   * caller. Do not add compact-only logic here.
   *
   * It touches only ciphertext already on disk: no decryption, so **no unlocked
   * session is required**.
   */
  async squashAllHistory(message: string): Promise<string> {
    // Full walk on purpose: a squash/rekey re-commits the entire tree, not a delta.
    await this.stageWorkingTree(null);

    // parent: [] makes this a ROOT commit — no ancestry to the history being replaced.
    // That orphan-ness is exactly what other devices detect as "history rewritten".
    const oid = await git.commit({ ...this.common, message, author: this.author(), parent: [] });

    const branch = await this.branchName();
    await git.writeRef({ ...this.common, ref: `refs/heads/${branch}`, value: oid, force: true });
    await this.push(true);
    return oid;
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
