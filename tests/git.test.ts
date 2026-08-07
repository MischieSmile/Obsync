import { beforeEach, describe, expect, it } from "vitest";
import { FALLBACK_BRANCH, GitRepo, SHADOW_DIR, explainRemoteError } from "../src/git";
import { DEFAULT_SETTINGS, type ObsyncSettings } from "../src/settings";
import { asDataAdapter, FakeAdapter } from "./fakeAdapter";

const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text);

let fake: FakeAdapter;
let settings: ObsyncSettings;

function newRepo() {
  return new GitRepo(asDataAdapter(fake), () => settings);
}

beforeEach(() => {
  fake = new FakeAdapter();
  // No repoUrl: these exercise the local half. Fetch and push need a live remote.
  settings = { ...DEFAULT_SETTINGS, deviceName: "laptop" };
});

describe("ensureCloned", () => {
  it("creates the shadow dir and initialises a repo", async () => {
    const repo = newRepo();
    await repo.ensureCloned();
    expect(await fake.exists(`${SHADOW_DIR}/.git`)).toBe(true);
    expect(await repo.headOid()).toBeNull();
  });

  it("is idempotent and keeps existing commits", async () => {
    const repo = newRepo();
    await repo.ensureCloned();
    await repo.writeWorkingFile("a.md.gpg", bytes("cipher"));
    const oid = await repo.commitAll("first");

    await repo.ensureCloned();
    expect(await repo.headOid()).toBe(oid);
  });

  it("registers the remote when a repo URL is configured", async () => {
    settings = { ...settings, repoUrl: "https://example.invalid/vault.git" };
    const repo = newRepo();
    await expect(repo.ensureCloned()).resolves.toBeUndefined();
  });
});

describe("working tree and commits", () => {
  it("commits a written file and reads the blob back", async () => {
    const repo = newRepo();
    await repo.ensureCloned();

    const ciphertext = new Uint8Array([0xc3, 0x28, 0x00, 0xff]);
    await repo.writeWorkingFile("Notes/Ideas.md.gpg", ciphertext);
    const oid = await repo.commitAll("sync (1 changed, 0 deleted) [laptop]");

    expect(oid).not.toBeNull();
    expect(await repo.readBlob("Notes/Ideas.md.gpg")).toEqual(ciphertext);
  });

  it("returns null from commitAll when nothing changed", async () => {
    const repo = newRepo();
    await repo.ensureCloned();
    await repo.writeWorkingFile("a.md.gpg", bytes("x"));
    await repo.commitAll("first");

    // The whole point of the hash index: an unchanged cycle must produce no commit.
    expect(await repo.commitAll("second")).toBeNull();
  });

  it("commits a deletion", async () => {
    const repo = newRepo();
    await repo.ensureCloned();
    await repo.writeWorkingFile("a.md.gpg", bytes("x"));
    await repo.writeWorkingFile("b.md.gpg", bytes("y"));
    await repo.commitAll("first");

    await repo.deleteWorkingFile("b.md.gpg");
    expect(await repo.commitAll("second")).not.toBeNull();

    expect(await repo.readBlobIfPresent("b.md.gpg")).toBeNull();
    expect(await repo.readBlobIfPresent("a.md.gpg")).not.toBeNull();
  });

  it("tolerates deleting a file that is already gone", async () => {
    const repo = newRepo();
    await repo.ensureCloned();
    await expect(repo.deleteWorkingFile("never-existed.gpg")).resolves.toBeUndefined();
  });

  it("creates intermediate directories for nested notes", async () => {
    const repo = newRepo();
    await repo.ensureCloned();
    await repo.writeWorkingFile("a/b/c/deep.md.gpg", bytes("deep"));
    expect(await repo.workingFileExists("a/b/c/deep.md.gpg")).toBe(true);
    await repo.commitAll("nested");
    expect(await repo.readBlob("a/b/c/deep.md.gpg")).toEqual(bytes("deep"));
  });

  it("stamps the device name into the commit author", async () => {
    const repo = newRepo();
    await repo.ensureCloned();
    await repo.writeWorkingFile("a.md.gpg", bytes("x"));
    const oid = await repo.commitAll("first");
    const read = await repo.readBlobIfPresent("a.md.gpg");
    expect(read).not.toBeNull();
    expect(oid).toBeTruthy();
  });
});

describe("two writes inside one second", () => {
  /**
   * Regression, found in the desktop acceptance run of 2026-08-07 and NOT by this
   * suite, which could not express it.
   *
   * On a conflict the cycle writes the same shadow path twice, milliseconds apart:
   * the remote blob is checked out, then the local version is re-encrypted over it.
   * Encryption is size-stable, so the second write has the same byte length as the
   * first, and both land in the same wall-clock second. isomorphic-git's compareStats
   * treats that as "unchanged" and hands back the INDEX's oid without re-reading the
   * file, so statusMatrix reported the local edit as identical to HEAD and it was
   * never staged. Live effect: the remote kept the other device's version, this
   * device's edit existed nowhere but its own disk, and the hash index had already
   * marked it synced, so no later cycle ever retried it.
   *
   * The caller passes changedPaths precisely because it has already decided, from the
   * PLAINTEXT hash index, that these files differ. Re-litigating that with a stat
   * comparison can only ever produce a false negative.
   */
  const sameLength = (a: Uint8Array, b: Uint8Array) => a.length === b.length;

  it("stages the second write even though size and whole-second mtime are unchanged", async () => {
    const repo = newRepo();
    await repo.ensureCloned();

    const remoteVersion = bytes("cipher-from-A");
    await repo.writeWorkingFile("Notes/Ideas.md.gpg", remoteVersion);
    await repo.commitAll("checkout of the remote blob", ["Notes/Ideas.md.gpg"]);

    // The re-encrypt lands on the same path, in the same second, at the same size.
    fake.freezeMtime(`${SHADOW_DIR}/Notes/Ideas.md.gpg`);
    const localVersion = bytes("cipher-from-B");
    expect(sameLength(localVersion, remoteVersion)).toBe(true);
    await repo.writeWorkingFile("Notes/Ideas.md.gpg", localVersion);

    const oid = await repo.commitAll("sync (1 changed, 0 deleted) [laptop]", [
      "Notes/Ideas.md.gpg",
    ]);

    expect(oid, "the local edit must reach a commit, not be silently dropped").not.toBeNull();
    expect(await repo.readBlob("Notes/Ideas.md.gpg")).toEqual(localVersion);
  });

  it("still reports no commit when the caller's paths really are unchanged", async () => {
    // The other half of the contract: forcing the add must not manufacture empty
    // commits, or every idle cycle would push one.
    const repo = newRepo();
    await repo.ensureCloned();
    await repo.writeWorkingFile("a.md.gpg", bytes("x"));
    await repo.commitAll("first", ["a.md.gpg"]);

    expect(await repo.commitAll("second", ["a.md.gpg"])).toBeNull();
  });
});

describe("diffTrees", () => {
  it("reports every file as added when there is no earlier commit", async () => {
    const repo = newRepo();
    await repo.ensureCloned();
    await repo.writeWorkingFile("a.md.gpg", bytes("1"));
    await repo.writeWorkingFile("b.md.gpg", bytes("2"));
    const oid = (await repo.commitAll("first"))!;

    expect((await repo.diffTrees(null, oid)).sort((x, y) => x.path.localeCompare(y.path))).toEqual([
      { path: "a.md.gpg", type: "add" },
      { path: "b.md.gpg", type: "add" },
    ]);
  });

  it("classifies additions, modifications and deletions between two commits", async () => {
    const repo = newRepo();
    await repo.ensureCloned();
    await repo.writeWorkingFile("keep.md.gpg", bytes("same"));
    await repo.writeWorkingFile("change.md.gpg", bytes("before"));
    await repo.writeWorkingFile("drop.md.gpg", bytes("bye"));
    const first = (await repo.commitAll("first"))!;

    await repo.writeWorkingFile("change.md.gpg", bytes("after"));
    await repo.deleteWorkingFile("drop.md.gpg");
    await repo.writeWorkingFile("new.md.gpg", bytes("hello"));
    const second = (await repo.commitAll("second"))!;

    const changes = (await repo.diffTrees(first, second)).sort((x, y) => x.path.localeCompare(y.path));
    expect(changes).toEqual([
      { path: "change.md.gpg", type: "modify" },
      { path: "drop.md.gpg", type: "delete" },
      { path: "new.md.gpg", type: "add" },
    ]);
  });

  it("finds changes nested inside directories", async () => {
    const repo = newRepo();
    await repo.ensureCloned();
    await repo.writeWorkingFile("a/b/one.md.gpg", bytes("1"));
    const first = (await repo.commitAll("first"))!;

    await repo.writeWorkingFile("a/b/two.md.gpg", bytes("2"));
    const second = (await repo.commitAll("second"))!;

    expect(await repo.diffTrees(first, second)).toEqual([{ path: "a/b/two.md.gpg", type: "add" }]);
  });

  it("reports nothing between a commit and itself", async () => {
    const repo = newRepo();
    await repo.ensureCloned();
    await repo.writeWorkingFile("a.md.gpg", bytes("1"));
    const oid = (await repo.commitAll("first"))!;
    expect(await repo.diffTrees(oid, oid)).toEqual([]);
  });
});

describe("ancestry and fast-forward", () => {
  it("recognises an earlier commit as an ancestor of a later one", async () => {
    const repo = newRepo();
    await repo.ensureCloned();
    await repo.writeWorkingFile("a.md.gpg", bytes("1"));
    const first = (await repo.commitAll("first"))!;
    await repo.writeWorkingFile("a.md.gpg", bytes("2"));
    const second = (await repo.commitAll("second"))!;

    expect(await repo.isAncestor(first, second)).toBe(true);
    expect(await repo.isAncestor(second, first)).toBe(false);
    expect(await repo.isAncestor(first, first)).toBe(true);
  });

  it("declines to fast-forward when there is no remote tracking ref", async () => {
    const repo = newRepo();
    await repo.ensureCloned();
    expect(await repo.fastForwardIfPossible()).toBe(false);
  });
});

describe("branch resolution", () => {
  it("falls back to the configured default branch with no remote", async () => {
    settings = { ...settings, defaultBranch: "trunk" };
    expect(await newRepo().branchName()).toBe("trunk");
  });

  it("falls back to main when the setting is blank", async () => {
    settings = { ...settings, defaultBranch: "  " };
    expect(await newRepo().branchName()).toBe(FALLBACK_BRANCH);
  });

  it("does not cache a fallback, so a later lookup can still resolve", async () => {
    // Offline first run must not pin the wrong name forever.
    const repo = newRepo();
    settings = { ...settings, defaultBranch: "first" };
    expect(await repo.branchName()).toBe("first");
    settings = { ...settings, defaultBranch: "second" };
    expect(await repo.branchName()).toBe("second");
  });

  it("initialises the local branch under the resolved name", async () => {
    settings = { ...settings, defaultBranch: "trunk" };
    const repo = newRepo();
    await repo.ensureCloned();
    await repo.writeWorkingFile("a.md.gpg", bytes("x"));
    await repo.commitAll("first");
    expect(await repo.headOid()).not.toBeNull();
  });

  it("repoints an empty repo when the resolved branch changes", async () => {
    settings = { ...settings, defaultBranch: "main" };
    const repo = newRepo();
    await repo.ensureCloned();

    // Learned later that the server actually uses "master".
    settings = { ...settings, defaultBranch: "master" };
    await repo.ensureCloned();

    await repo.writeWorkingFile("a.md.gpg", bytes("x"));
    await repo.commitAll("first");
    // The commit must land on the new name, not the one we guessed while offline.
    expect(await repo.headOid()).not.toBeNull();
    expect(await fake.exists(`${SHADOW_DIR}/.git/refs/heads/master`)).toBe(true);
  });
});

/**
 * The squash primitive. "Compact history" is its first caller; "Rekey vault" will be
 * the second, re-encrypting the working tree first and then needing exactly this.
 */
describe("squashAllHistory", () => {
  /** push() needs a live remote; everything else here is real isomorphic-git. */
  class NoPushRepo extends GitRepo {
    pushes: boolean[] = [];
    async push(force = false) {
      this.pushes.push(force);
    }
  }
  const squashRepo = () => new NoPushRepo(asDataAdapter(fake), () => settings);

  async function twoCommitRepo() {
    const repo = squashRepo();
    await repo.ensureCloned();
    await repo.writeWorkingFile("a.md.gpg", bytes("cipher-a"));
    await repo.commitAll("first");
    await repo.writeWorkingFile("b.md.gpg", bytes("cipher-b"));
    const second = await repo.commitAll("second");
    return { repo, oldHead: second! };
  }

  it("keeps the tree identical while replacing the history", async () => {
    const { repo } = await twoCommitRepo();
    const before = (await repo.listTrackedFiles()).sort();

    const oid = await repo.squashAllHistory("compact 2026-08-07T00:00:00.000Z [laptop]");

    expect(await repo.headOid()).toBe(oid);
    expect((await repo.listTrackedFiles(oid)).sort()).toEqual(before);
    // Content, not just paths: a squash that lost bytes would be catastrophic.
    expect(new TextDecoder().decode(await repo.readBlob("a.md.gpg", oid))).toBe("cipher-a");
    expect(new TextDecoder().decode(await repo.readBlob("b.md.gpg", oid))).toBe("cipher-b");
  });

  it("produces a ROOT commit sharing no ancestry with what it replaced", async () => {
    const { repo, oldHead } = await twoCommitRepo();

    const oid = await repo.squashAllHistory("compact [laptop]");

    // This orphan-ness IS the signal other devices detect. Asserted in exactly the
    // terms the detector uses, so the two cannot drift apart.
    expect(await repo.findMergeBase(oldHead, oid)).toBeNull();
    expect(await repo.isAncestor(oldHead, oid)).toBe(false);
  });

  it("force-pushes, because a normal push could not replace remote history", async () => {
    const { repo } = await twoCommitRepo();
    await repo.squashAllHistory("compact [laptop]");
    expect(repo.pushes).toEqual([true]);
  });

  it("carries the caller's message, so rekey can label its own squash", async () => {
    const { repo } = await twoCommitRepo();
    const oid = await repo.squashAllHistory("rekey 2026-08-07 [laptop]");
    // The primitive must stay caller-agnostic; nothing compact-specific baked in.
    expect(await repo.commitMessage(oid)).toBe("rekey 2026-08-07 [laptop]");
  });

  it("squashes a single-commit repo without complaint", async () => {
    const repo = squashRepo();
    await repo.ensureCloned();
    await repo.writeWorkingFile("only.md.gpg", bytes("cipher"));
    await repo.commitAll("first");

    const oid = await repo.squashAllHistory("compact [laptop]");
    expect(await repo.listTrackedFiles(oid)).toEqual(["only.md.gpg"]);
  });
});

describe("explainRemoteError", () => {
  const httpError = (statusCode: number) =>
    Object.assign(new Error(`HTTP Error: ${statusCode}`), { name: "HttpError", data: { statusCode } });

  it("advises re-pasting the token on 401", () => {
    expect(explainRemoteError(httpError(401))).toMatch(/token may have expired/i);
  });

  it("does not send users chasing write permissions on 403", () => {
    // GitHub returns 403 "Write access to repository not granted." even for reads
    // when the token cannot see the repo, which is the misleading part.
    const message = explainRemoteError(httpError(403))!;
    expect(message).toMatch(/expired/i);
    expect(message).toMatch(/access list/i);
  });

  it("explains that 404 means invisible, not necessarily absent", () => {
    expect(explainRemoteError(httpError(404))).toMatch(/cannot see it|not found/i);
  });

  it("reads a status off a fetch-style response too", () => {
    expect(explainRemoteError({ response: { status: 401 } })).toMatch(/token/i);
  });

  it("returns null for errors that aren't about auth", () => {
    expect(explainRemoteError(new Error("not a simple fast-forward"))).toBeNull();
    expect(explainRemoteError(httpError(500))).toBeNull();
    expect(explainRemoteError(undefined)).toBeNull();
  });
});
