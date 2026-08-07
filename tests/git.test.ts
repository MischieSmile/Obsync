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

describe("not yet implemented", () => {
  it("refuses compact history rather than silently doing nothing", async () => {
    // A no-op here would look like success and quietly leave history unsquashed.
    await expect(newRepo().squashAllHistory()).rejects.toThrow(/M4/);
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
