import { describe, expect, it } from "vitest";
import * as git from "isomorphic-git";
import { createGitFs, joinPath, type FsError } from "../src/fsAdapter";
import { asDataAdapter, FakeAdapter } from "./fakeAdapter";

const SHADOW = ".obsidian/plugins/obsync/repo";

function setup(root = SHADOW) {
  const fake = new FakeAdapter();
  // GitRepo.ensureCloned is responsible for creating the shadow dir before any git
  // operation; the fs adapter deliberately does no I/O at construction.
  fake.mkdirSync(root);
  return { fake, fs: createGitFs(asDataAdapter(fake), root) };
}

async function codeOf(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
    return undefined;
  } catch (e) {
    return (e as FsError).code;
  }
}

describe("joinPath", () => {
  it("roots paths under the shadow dir", () => {
    expect(joinPath(SHADOW, "Notes/Ideas.md.gpg")).toBe(`${SHADOW}/Notes/Ideas.md.gpg`);
  });

  it("normalizes the leading slash isomorphic-git passes for dir '/'", () => {
    expect(joinPath(SHADOW, "/.git/config")).toBe(`${SHADOW}/.git/config`);
    expect(joinPath(SHADOW, "//.git//objects//")).toBe(`${SHADOW}/.git/objects`);
  });

  it("resolves . and .. without escaping above the root", () => {
    expect(joinPath(SHADOW, "./Notes/../Ideas.md")).toBe(`${SHADOW}/Ideas.md`);
    expect(joinPath("a/b", "../../../..")).toBe("");
  });
});

describe("error shapes", () => {
  it("throws ENOENT from stat rather than resolving null", async () => {
    const { fs } = setup();
    // isomorphic-git's exists() decides absence purely from err.code === 'ENOENT';
    // a resolved null would read as "this path exists".
    expect(await codeOf(() => fs.promises.stat("missing.txt"))).toBe("ENOENT");
    expect(await codeOf(() => fs.promises.lstat("missing.txt"))).toBe("ENOENT");
  });

  it("throws ENOENT from readFile and unlink for missing paths", async () => {
    const { fs } = setup();
    expect(await codeOf(() => fs.promises.readFile("missing.txt"))).toBe("ENOENT");
    expect(await codeOf(() => fs.promises.unlink("missing.txt"))).toBe("ENOENT");
  });

  it("throws EEXIST when mkdir targets an existing directory", async () => {
    const { fs } = setup();
    await fs.promises.mkdir("objects");
    expect(await codeOf(() => fs.promises.mkdir("objects"))).toBe("EEXIST");
  });

  it("distinguishes ENOTDIR from ENOENT in readdir", async () => {
    const { fs } = setup();
    await fs.promises.mkdir("dir");
    await fs.promises.writeFile("dir/file.txt", "x");
    expect(await codeOf(() => fs.promises.readdir("dir/file.txt"))).toBe("ENOTDIR");
    expect(await codeOf(() => fs.promises.readdir("nope"))).toBe("ENOENT");
  });

  it("reports ENOSYS for symlink operations", async () => {
    const { fs } = setup();
    expect(await codeOf(() => fs.promises.readlink("anything"))).toBe("ENOSYS");
    expect(await codeOf(() => fs.promises.symlink("target", "link"))).toBe("ENOSYS");
  });
});

describe("read/write round-trips", () => {
  it("preserves arbitrary bytes, including a Uint8Array view over a larger buffer", async () => {
    const { fs } = setup();
    await fs.promises.mkdir("Notes");

    const ciphertext = new Uint8Array([0x00, 0xc3, 0x28, 0xff, 0x0a, 0x1b]);
    await fs.promises.writeFile("Notes/a.gpg", ciphertext);
    expect(await fs.promises.readFile("Notes/a.gpg")).toEqual(ciphertext);

    // openpgp hands back subarray views; writeBinary must not send the whole buffer.
    const view = new Uint8Array([9, 9, 1, 2, 3, 9]).subarray(2, 5);
    await fs.promises.writeFile("Notes/b.gpg", view);
    expect(await fs.promises.readFile("Notes/b.gpg")).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("writes a pooled Node Buffer without dragging in the rest of the pool", async () => {
    const { fs } = setup();
    // Regression: isomorphic-git passes Buffers on desktop, and Buffer.prototype.slice
    // is subarray (a view), so a slice()-based copy leaks the shared 8KB Buffer pool
    // into the file. Small allocUnsafe Buffers are pooled, which is the risky case.
    const pooled = Buffer.allocUnsafe(16);
    pooled.fill(0xab);
    expect(pooled.byteLength).toBeLessThan(pooled.buffer.byteLength);

    await fs.promises.writeFile("pooled.bin", pooled);
    const readBack = (await fs.promises.readFile("pooled.bin")) as Uint8Array;
    expect(readBack.byteLength).toBe(16);
    expect(readBack).toEqual(new Uint8Array(16).fill(0xab));
  });

  it("returns a string only when an encoding is requested", async () => {
    const { fs } = setup();
    await fs.promises.writeFile("plain.txt", "hello ünïcode");
    expect(await fs.promises.readFile("plain.txt", "utf8")).toBe("hello ünïcode");
    expect(await fs.promises.readFile("plain.txt", { encoding: "utf8" })).toBe("hello ünïcode");
    expect(await fs.promises.readFile("plain.txt")).toBeInstanceOf(Uint8Array);
  });

  it("returns bare entry names from readdir, not full vault paths", async () => {
    const { fs } = setup();
    await fs.promises.mkdir("Notes");
    await fs.promises.mkdir("Notes/Sub");
    await fs.promises.writeFile("Notes/a.gpg", "a");
    await fs.promises.writeFile("Notes/b.gpg", "b");
    expect(await fs.promises.readdir("Notes")).toEqual(["Sub", "a.gpg", "b.gpg"]);
  });

  it("writes everything under the shadow dir and nowhere else", async () => {
    const { fake, fs } = setup();
    await fs.promises.mkdir("Notes");
    await fs.promises.writeFile("Notes/a.gpg", "a");
    expect(fake.snapshot()).toEqual([`${SHADOW}/Notes/a.gpg`]);
  });
});

describe("driving isomorphic-git through the adapter", () => {
  const author = { name: "Obsync", email: "obsync@example.invalid" };

  it("runs init, add, commit and reads the blob back", async () => {
    const { fake, fs } = setup();
    const dir = "/";

    await git.init({ fs, dir, defaultBranch: "main" });

    const ciphertext = new Uint8Array([0xc3, 0x28, 0x00, 0xff]);
    await fs.promises.mkdir("Notes");
    await fs.promises.writeFile("Notes/Ideas.md.gpg", ciphertext);

    await git.add({ fs, dir, filepath: "Notes/Ideas.md.gpg" });
    const oid = await git.commit({ fs, dir, author, message: "sync (1 changed, 0 deleted) [test]" });

    const log = await git.log({ fs, dir });
    expect(log).toHaveLength(1);
    expect(log[0].oid).toBe(oid);
    expect(log[0].commit.message.trim()).toBe("sync (1 changed, 0 deleted) [test]");

    expect(await git.listFiles({ fs, dir, ref: "HEAD" })).toEqual(["Notes/Ideas.md.gpg"]);

    const { blob } = await git.readBlob({ fs, dir, oid, filepath: "Notes/Ideas.md.gpg" });
    expect(new Uint8Array(blob)).toEqual(ciphertext);

    // The whole repo, objects included, must live under the shadow dir.
    expect(fake.snapshot().every((path) => path.startsWith(`${SHADOW}/`))).toBe(true);
  });

  it("tracks a second commit and a deletion", async () => {
    const { fs } = setup();
    const dir = "/";
    await git.init({ fs, dir, defaultBranch: "main" });

    await fs.promises.writeFile("a.gpg", new Uint8Array([1]));
    await fs.promises.writeFile("b.gpg", new Uint8Array([2]));
    await git.add({ fs, dir, filepath: "a.gpg" });
    await git.add({ fs, dir, filepath: "b.gpg" });
    await git.commit({ fs, dir, author, message: "first" });

    await fs.promises.unlink("b.gpg");
    await git.remove({ fs, dir, filepath: "b.gpg" });
    await git.commit({ fs, dir, author, message: "second" });

    expect(await git.listFiles({ fs, dir, ref: "HEAD" })).toEqual(["a.gpg"]);
    expect(await git.log({ fs, dir })).toHaveLength(2);
  });

  it("reports a modified file through statusMatrix", async () => {
    const { fs } = setup();
    const dir = "/";
    await git.init({ fs, dir, defaultBranch: "main" });

    await fs.promises.writeFile("note.gpg", new Uint8Array([1, 2, 3]));
    await git.add({ fs, dir, filepath: "note.gpg" });
    await git.commit({ fs, dir, author, message: "first" });

    // Re-encrypting produces different bytes for identical plaintext; the working
    // tree must surface that as modified so the sync cycle can see it.
    await fs.promises.writeFile("note.gpg", new Uint8Array([4, 5, 6, 7]));

    const status = await git.statusMatrix({ fs, dir });
    expect(status).toEqual([["note.gpg", 1, 2, 1]]);
  });
});
