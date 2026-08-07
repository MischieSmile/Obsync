import { beforeEach, describe, expect, it } from "vitest";
import { HashIndex, sha256Hex } from "../src/hashIndex";
import { asDataAdapter, FakeAdapter } from "./fakeAdapter";
import { PNG_1X1, VALID_UTF8_BINARY, WITH_NULS, sameBytes } from "./binaryFixtures";

const DATA_DIR = ".obsidian/plugins/obsync";
const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text);

let fake: FakeAdapter;

function newIndex() {
  return new HashIndex(asDataAdapter(fake), DATA_DIR);
}

beforeEach(() => {
  fake = new FakeAdapter();
  fake.mkdirSync(DATA_DIR);
});

describe("sha256Hex", () => {
  it("matches the known digest of the empty input", async () => {
    expect(await sha256Hex(new Uint8Array(0))).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
  });

  it("matches the known digest of 'abc'", async () => {
    expect(await sha256Hex(bytes("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
  });
});

describe("change detection", () => {
  it("treats a never-synced note as changed", async () => {
    const index = newIndex();
    await index.load();
    expect(await index.hasChanged("Notes/Ideas.md", bytes("hello"))).toBe(true);
  });

  it("treats identical plaintext as unchanged", async () => {
    const index = newIndex();
    await index.load();
    await index.setSynced("Notes/Ideas.md", bytes("hello"));
    // The invariant that keeps git quiet: unchanged plaintext must never be
    // re-encrypted, because fresh ciphertext would look like a modification.
    expect(await index.hasChanged("Notes/Ideas.md", bytes("hello"))).toBe(false);
  });

  it("detects a single-byte edit", async () => {
    const index = newIndex();
    await index.load();
    await index.setSynced("Notes/Ideas.md", bytes("hello"));
    expect(await index.hasChanged("Notes/Ideas.md", bytes("hellp"))).toBe(true);
  });
});

describe("base snapshots", () => {
  it("stores and returns the last-synced plaintext", async () => {
    const index = newIndex();
    await index.load();
    await index.setSynced("Notes/Ideas.md", bytes("# Ideas\n\ncafé ☕\n"));
    expect(await index.readBase("Notes/Ideas.md")).toBe("# Ideas\n\ncafé ☕\n");
  });

  it("mirrors nested paths, creating intermediate directories", async () => {
    const index = newIndex();
    await index.load();
    await index.setSynced("a/b/c/deep.md", bytes("deep"));
    expect(await index.readBase("a/b/c/deep.md")).toBe("deep");
    expect(fake.snapshot()).toContain(`${DATA_DIR}/base/a/b/c/deep.md`);
  });

  it("overwrites the snapshot on re-sync", async () => {
    const index = newIndex();
    await index.load();
    await index.setSynced("n.md", bytes("v1"));
    await index.setSynced("n.md", bytes("v2"));
    expect(await index.readBase("n.md")).toBe("v2");
  });

  it("preserves bytes that aren't valid UTF-8 via readBaseBytes", async () => {
    const index = newIndex();
    await index.load();
    const raw = new Uint8Array([0xff, 0xfe, 0x00, 0x80]);
    await index.setSynced("weird.bin", raw);
    expect(await index.readBaseBytes("weird.bin")).toEqual(raw);
  });

  it("returns null for a note with no snapshot rather than throwing", async () => {
    const index = newIndex();
    await index.load();
    // Null is the ordinary "no ancestor" outcome; the caller writes a conflict file.
    expect(await index.readBase("never-synced.md")).toBeNull();
    expect(await index.readBaseBytes("never-synced.md")).toBeNull();
  });

  it("degrades to null when the snapshot is unreadable, and never blocks", async () => {
    const index = newIndex();
    await index.load();
    await index.setSynced("n.md", bytes("content"));

    fake.breakRead(`${DATA_DIR}/base/n.md`);

    expect(await index.readBase("n.md")).toBeNull();
    // The hash entry survives, so the note is still correctly seen as unchanged.
    expect(await index.hasChanged("n.md", bytes("content"))).toBe(false);
  });
});

describe("removal", () => {
  it("forgets the entry and deletes the snapshot", async () => {
    const index = newIndex();
    await index.load();
    await index.setSynced("gone.md", bytes("x"));
    await index.remove("gone.md");

    expect(index.get("gone.md")).toBeUndefined();
    expect(await index.readBase("gone.md")).toBeNull();
    expect(await index.hasChanged("gone.md", bytes("x"))).toBe(true);
  });

  it("still forgets the entry when the snapshot won't delete", async () => {
    const index = newIndex();
    await index.load();
    await index.setSynced("gone.md", bytes("x"));
    fake.breakRemove(`${DATA_DIR}/base/gone.md`);

    await expect(index.remove("gone.md")).resolves.toBeUndefined();
    expect(index.get("gone.md")).toBeUndefined();
  });

  it("tolerates removing a note it never knew about", async () => {
    const index = newIndex();
    await index.load();
    await expect(index.remove("unknown.md")).resolves.toBeUndefined();
  });
});

describe("persistence", () => {
  it("survives a reload", async () => {
    const first = newIndex();
    await first.load();
    await first.setSynced("a.md", bytes("alpha"));
    await first.setSynced("b/c.md", bytes("beta"));
    await first.save();

    const second = newIndex();
    await second.load();
    expect(second.paths().sort()).toEqual(["a.md", "b/c.md"]);
    expect(await second.hasChanged("a.md", bytes("alpha"))).toBe(false);
    expect(await second.readBase("b/c.md")).toBe("beta");
  });

  it("does not persist entries until save() is called", async () => {
    const first = newIndex();
    await first.load();
    await first.setSynced("a.md", bytes("alpha"));
    // No save(): a cycle that dies before pushing must not claim the note is synced.
    const second = newIndex();
    await second.load();
    expect(await second.hasChanged("a.md", bytes("alpha"))).toBe(true);
  });

  it("starts empty when the index file is corrupt instead of throwing", async () => {
    await fake.write(`${DATA_DIR}/index.json`, "{ not json");
    const index = newIndex();
    await expect(index.load()).resolves.toBeUndefined();
    expect(index.paths()).toEqual([]);
  });

  it("ignores an index written by a future version", async () => {
    await fake.write(`${DATA_DIR}/index.json`, JSON.stringify({ version: 99, entries: { "a.md": { sha256: "x" } } }));
    const index = newIndex();
    await index.load();
    expect(index.paths()).toEqual([]);
  });

  it("drops malformed entries but keeps good ones", async () => {
    await fake.write(
      `${DATA_DIR}/index.json`,
      JSON.stringify({ version: 1, entries: { "good.md": { sha256: "abc", syncedAt: 1 }, "bad.md": { nope: true } } })
    );
    const index = newIndex();
    await index.load();
    expect(index.paths()).toEqual(["good.md"]);
  });

  it("creates the data dir when saving into a fresh vault", async () => {
    fake = new FakeAdapter();
    const index = newIndex();
    await index.load();
    await index.setSynced("a.md", bytes("alpha"));
    await expect(index.save()).resolves.toBeUndefined();
    expect(fake.snapshot()).toContain(`${DATA_DIR}/index.json`);
  });
});

/**
 * Binary safety. `sha256Hex` must hash raw bytes: two distinct binaries can decode to
 * the SAME string under UTF-8 replacement, so a string-based hash would treat them as
 * identical and one of them would silently never sync.
 */
describe("binary content", () => {
  it("distinguishes binaries that collapse to the same decoded string", async () => {
    const a = new Uint8Array([0xff, 0xfe]);
    const b = new Uint8Array([0xff, 0xff]);
    // Both decode to the same replacement characters...
    expect(new TextDecoder().decode(a)).toBe(new TextDecoder().decode(b));
    // ...but must hash differently, or change detection breaks for binary files.
    expect(await sha256Hex(a)).not.toBe(await sha256Hex(b));
  });

  it("detects a one-byte change inside an image", async () => {
    const index = newIndex();
    await index.setSynced("Attachments/pic.png", PNG_1X1);

    const tweaked = new Uint8Array(PNG_1X1);
    tweaked[40] ^= 0x01;

    expect(await index.hasChanged("Attachments/pic.png", PNG_1X1)).toBe(false);
    expect(await index.hasChanged("Attachments/pic.png", tweaked)).toBe(true);
  });

  it("stores and returns binary base snapshots byte-identically", async () => {
    const index = newIndex();
    for (const [path, data] of [
      ["Attachments/pic.png", PNG_1X1],
      ["Attachments/odd.bin", WITH_NULS],
      ["Attachments/clip.mp3", VALID_UTF8_BINARY],
    ] as const) {
      await index.setSynced(path, data);
      const back = await index.readBaseBytes(path);
      expect(back, path).not.toBeNull();
      expect(sameBytes(back!, data), `${path} must survive unchanged`).toBe(true);
    }
  });

  it("survives a save/load cycle with binary entries", async () => {
    const first = newIndex();
    await first.setSynced("Attachments/pic.png", PNG_1X1);
    await first.save();

    const second = newIndex();
    await second.load();

    expect(await second.hasChanged("Attachments/pic.png", PNG_1X1)).toBe(false);
    expect(sameBytes((await second.readBaseBytes("Attachments/pic.png"))!, PNG_1X1)).toBe(true);
  });
});
