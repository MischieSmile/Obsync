import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  PassphraseSession,
  decryptBytes,
  encryptBytes,
  generateMasterKey,
  wrapMasterKey,
  type VaultKey,
} from "../src/crypto";
import { GitRepo } from "../src/git";
import { HashIndex } from "../src/hashIndex";
import { DEFAULT_SETTINGS, type ObsyncSettings } from "../src/settings";
import { DebugLog } from "../src/log";
import { SyncEngine, type SyncStatus, type VaultIO } from "../src/syncEngine";
import { asDataAdapter, FakeAdapter } from "./fakeAdapter";

const DATA_DIR = ".obsidian/plugins/obsync";
const PASSPHRASE = "correct horse battery staple zebra";
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const bytes = (t: string) => encoder.encode(t);

/** In-memory vault. Trash moves the file aside rather than dropping it. */
class MemoryVault implements VaultIO {
  files = new Map<string, Uint8Array>();
  trashed = new Map<string, Uint8Array>();
  deleted: string[] = [];

  put(path: string, text: string) {
    this.files.set(path, bytes(text));
  }
  text(path: string): string | undefined {
    const data = this.files.get(path);
    return data && decoder.decode(data);
  }
  async list() {
    return [...this.files.keys()];
  }
  async read(path: string) {
    const data = this.files.get(path);
    if (!data) throw new Error(`ENOENT ${path}`);
    return data;
  }
  async write(path: string, data: Uint8Array) {
    this.files.set(path, data);
  }
  async exists(path: string) {
    return this.files.has(path);
  }
  async trash(path: string) {
    const data = this.files.get(path);
    if (data) this.trashed.set(path, data);
    this.files.delete(path);
  }
  async delete(path: string) {
    this.deleted.push(path);
    this.files.delete(path);
  }
}

/**
 * Stubs only the network boundary. Everything else — objects, trees, diffs, resets —
 * is real isomorphic-git against the in-memory adapter.
 */
class OfflineRepo extends GitRepo {
  remote: string | null = null;
  pushes = 0;

  async fetchRemote() {
    return { remoteOid: this.remote, remoteMoved: this.remote !== null };
  }
  async remoteTrackingOid() {
    return this.remote;
  }
  async push() {
    this.pushes++;
  }
}

let fake: FakeAdapter;
let vault: MemoryVault;
let repo: OfflineRepo;
let index: HashIndex;
let settings: ObsyncSettings;
let notices: string[];

const vaultKey: VaultKey = generateMasterKey();
let wrappedKey: Uint8Array;

beforeAll(async () => {
  // Argon2 is deliberately expensive; pay it once for the whole suite.
  wrappedKey = await wrapMasterKey(vaultKey, PASSPHRASE);
}, 30_000);

function newEngine() {
  const session = new PassphraseSession({} as never);
  // A shared key blob, as every device of one vault would see. Without this each
  // engine would mint its own master key and read nothing the previous one wrote.
  session.configure(
    { read: async () => wrappedKey, write: async () => {} },
    { ask: async () => PASSPHRASE }
  );
  return new SyncEngine({
    session,
    repo,
    index,
    vault,
    log: new DebugLog(() => false, () => []),
    getSettings: () => settings,
    notify: (m) => notices.push(m),
    registerInterval: () => {},
  });
}

beforeEach(async () => {
  fake = new FakeAdapter();
  vault = new MemoryVault();
  settings = { ...DEFAULT_SETTINGS, deviceName: "laptop", repoUrl: "https://example.invalid/v.git" };
  notices = [];
  repo = new OfflineRepo(asDataAdapter(fake), () => settings);
  index = new HashIndex(asDataAdapter(fake), DATA_DIR);
  await repo.ensureCloned();
  await index.load();
});

/** Build a commit representing another device's state, then rewind to `restoreTo`. */
async function makeRemoteCommit(
  files: Record<string, string | null>,
  restoreTo: string | null
): Promise<string> {
  for (const [path, content] of Object.entries(files)) {
    if (content === null) await repo.deleteWorkingFile(`${path}.gpg`);
    else await repo.writeWorkingFile(`${path}.gpg`, await encryptBytes(bytes(content), vaultKey));
  }
  const oid = (await repo.commitAll("remote"))!;
  if (restoreTo) await repo.resetTo(restoreTo);
  return oid;
}

describe("local changes", () => {
  it("encrypts, commits and pushes on the first cycle", async () => {
    vault.put("Notes/Ideas.md", "# Ideas\n");
    vault.put("Journal/Today.md", "today\n");

    const outcome = await newEngine().runCycle("manual");

    expect(outcome.changed).toBe(2);
    expect(outcome.committed).toBe(true);
    expect(repo.pushes).toBe(1);

    const blob = await repo.readBlob("Notes/Ideas.md.gpg");
    expect(decoder.decode(await decryptBytes(blob, vaultKey))).toBe("# Ideas\n");
  });

  it("stores no plaintext in the shadow repo", async () => {
    vault.put("Secret.md", "MARKER-TEXT");
    await newEngine().runCycle("manual");

    const stored = fake.snapshot().filter((p) => p.startsWith(".obsidian/plugins/obsync/repo/"));
    expect(stored).toContain(".obsidian/plugins/obsync/repo/Secret.md.gpg");
    for (const path of stored) {
      expect(decoder.decode(await fake.readBytes(path))).not.toContain("MARKER-TEXT");
    }
  });

  it("makes no commit when nothing changed", async () => {
    vault.put("a.md", "unchanged");
    await newEngine().runCycle("manual");
    const first = repo.pushes;

    const outcome = await newEngine().runCycle("manual");

    // The hash index earning its keep: re-encrypting would make git see a change.
    expect(outcome.changed).toBe(0);
    expect(outcome.committed).toBe(false);
    expect(repo.pushes).toBe(first);
  });

  it("re-encrypts only the note that changed", async () => {
    vault.put("a.md", "alpha");
    vault.put("b.md", "beta");
    await newEngine().runCycle("manual");

    vault.put("b.md", "beta edited");
    const outcome = await newEngine().runCycle("manual");

    expect(outcome.changed).toBe(1);
    expect(decoder.decode(await decryptBytes(await repo.readBlob("b.md.gpg"), vaultKey))).toBe("beta edited");
  });

  it("propagates a local deletion, including one made while closed", async () => {
    vault.put("a.md", "alpha");
    vault.put("gone.md", "bye");
    await newEngine().runCycle("manual");

    vault.files.delete("gone.md");
    const outcome = await newEngine().runCycle("manual");

    expect(outcome.deleted).toBe(1);
    expect(await repo.readBlobIfPresent("gone.md.gpg")).toBeNull();
    expect(index.get("gone.md")).toBeUndefined();
  });

  it("skips excluded folders and never syncs .obsidian", async () => {
    settings = { ...settings, excludedFolders: ["Private"] };
    vault.put("Notes/keep.md", "keep");
    vault.put("Private/secret.md", "secret");
    vault.put(".obsidian/workspace.json", "{}");

    await newEngine().runCycle("manual");

    expect(await repo.readBlobIfPresent("Notes/keep.md.gpg")).not.toBeNull();
    expect(await repo.readBlobIfPresent("Private/secret.md.gpg")).toBeNull();
    expect(await repo.readBlobIfPresent(".obsidian/workspace.json.gpg")).toBeNull();
  });

  it("records nothing as synced when the push fails", async () => {
    vault.put("a.md", "alpha");
    repo.push = async () => {
      throw new Error("network down");
    };

    await expect(newEngine().runCycle("manual")).rejects.toThrow("network down");
    // Next launch must still see this note as needing a push.
    expect(await index.hasChanged("a.md", bytes("alpha"))).toBe(true);
  });
});

describe("index loading", () => {
  it("loads a persisted index on a manual sync that follows no startupSync", async () => {
    vault.put("a.md", "alpha");
    await newEngine().runCycle("manual");

    // Simulate a fresh launch where startupSync never ran — no repo URL yet at
    // layout-ready, or offline — and the user hits "Sync now" directly. A cycle that
    // skipped loading the index would see an empty one and re-encrypt every note.
    index = new HashIndex(asDataAdapter(fake), DATA_DIR);
    const outcome = await newEngine().runCycle("manual");

    expect(outcome.changed).toBe(0);
    expect(outcome.committed).toBe(false);
  });

  it("does no work and warns when no repository is configured", async () => {
    settings = { ...settings, repoUrl: "" };
    vault.put("a.md", "alpha");

    const outcome = await newEngine().runCycle("manual");

    expect(outcome.committed).toBe(false);
    expect(repo.pushes).toBe(0);
    expect(notices.some((n) => n.includes("repository URL"))).toBe(true);
  });
});

describe("integrating remote changes", () => {
  it("brings down a note created on another device", async () => {
    vault.put("mine.md", "mine");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;

    repo.remote = await makeRemoteCommit({ "theirs.md": "from the other device" }, base);
    await newEngine().runCycle("manual");

    expect(vault.text("theirs.md")).toBe("from the other device");
  });

  it("takes the remote version of a note we haven't touched", async () => {
    vault.put("shared.md", "v1");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;

    repo.remote = await makeRemoteCommit({ "shared.md": "v2 from elsewhere" }, base);
    await newEngine().runCycle("manual");

    expect(vault.text("shared.md")).toBe("v2 from elsewhere");
  });

  it("merges non-overlapping edits from both sides", async () => {
    vault.put("note.md", "line one\nline two\nline three\n");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;

    repo.remote = await makeRemoteCommit({ "note.md": "line one\nline two\nline three\nline four\n" }, base);
    vault.put("note.md", "line zero\nline one\nline two\nline three\n");

    await newEngine().runCycle("manual");

    expect(vault.text("note.md")).toBe("line zero\nline one\nline two\nline three\nline four\n");
    expect(notices.some((n) => n.includes("conflicting"))).toBe(false);
  });

  it("keeps both versions when edits genuinely overlap", async () => {
    vault.put("note.md", "title: draft\n");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;

    repo.remote = await makeRemoteCommit({ "note.md": "title: their version\n" }, base);
    vault.put("note.md", "title: my version\n");

    const outcome = await newEngine().runCycle("manual");

    // Local stays put; the remote side is parked beside it. Neither is dropped.
    expect(vault.text("note.md")).toBe("title: my version\n");
    const conflict = [...vault.files.keys()].find((p) => p.includes("conflict from"));
    expect(conflict).toBeDefined();
    expect(vault.text(conflict!)).toBe("title: their version\n");
    expect(outcome.conflicts).toEqual(["note.md"]);
  });

  it("never writes conflict markers into a note", async () => {
    vault.put("note.md", "one\n");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;

    repo.remote = await makeRemoteCommit({ "note.md": "theirs\n" }, base);
    vault.put("note.md", "mine\n");
    await newEngine().runCycle("manual");

    for (const text of [...vault.files.values()].map((v) => decoder.decode(v))) {
      expect(text).not.toContain("<<<<<<<");
      expect(text).not.toContain(">>>>>>>");
    }
  });

  it("falls back to a conflict file when the base snapshot is missing", async () => {
    vault.put("note.md", "original\n");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;

    repo.remote = await makeRemoteCommit({ "note.md": "their edit\n" }, base);
    vault.put("note.md", "my edit\n");
    // baseDir is a disposable cache: losing it must degrade, not block or destroy.
    fake.breakRead(`${DATA_DIR}/base/note.md`);

    const outcome = await newEngine().runCycle("manual");

    expect(vault.text("note.md")).toBe("my edit\n");
    expect(outcome.conflicts).toEqual(["note.md"]);
    expect([...vault.files.keys()].some((p) => p.includes("conflict from"))).toBe(true);
  });

  it("trashes a note deleted on another device", async () => {
    vault.put("doomed.md", "bye");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;

    repo.remote = await makeRemoteCommit({ "doomed.md": null }, base);
    await newEngine().runCycle("manual");

    expect(vault.files.has("doomed.md")).toBe(false);
    expect(vault.trashed.get("doomed.md")).toEqual(bytes("bye"));
    expect(vault.deleted).toEqual([]);
  });

  it("deletes outright when trashOnRemoteDelete is off", async () => {
    settings = { ...settings, trashOnRemoteDelete: false };
    vault.put("doomed.md", "bye");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;

    repo.remote = await makeRemoteCommit({ "doomed.md": null }, base);
    await newEngine().runCycle("manual");

    expect(vault.deleted).toEqual(["doomed.md"]);
  });

  it("keeps a note that was edited here and deleted there", async () => {
    vault.put("contested.md", "v1");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;

    repo.remote = await makeRemoteCommit({ "contested.md": null }, base);
    vault.put("contested.md", "v2 edited locally");

    await newEngine().runCycle("manual");

    // A sync bug must never destroy a note; the local edit wins and is pushed back.
    expect(vault.text("contested.md")).toBe("v2 edited locally");
    expect(await repo.readBlobIfPresent("contested.md.gpg")).not.toBeNull();
  });

  it("does not overwrite a note edited during the pull", async () => {
    vault.put("note.md", "original\n");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;

    repo.remote = await makeRemoteCommit({ "note.md": "remote rewrite\n" }, base);
    vault.put("note.md", "typed while syncing\n");

    await newEngine().runCycle("manual");

    expect(vault.text("note.md")).toBe("typed while syncing\n");
  });
});

describe("conflict attribution", () => {
  it("names the conflict file after the device the content came from", async () => {
    vault.put("note.md", "title: draft\n");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;

    // The remote commit is authored by the other device.
    settings = { ...settings, deviceName: "phone" };
    repo.remote = await makeRemoteCommit({ "note.md": "title: from the phone\n" }, base);
    settings = { ...settings, deviceName: "laptop" };
    vault.put("note.md", "title: from the laptop\n");

    await newEngine().runCycle("manual");

    const conflict = [...vault.files.keys()].find((p) => p.includes("conflict from"));
    expect(conflict).toBeDefined();
    // The file holds the phone's text, so it must say phone — naming it after the
    // local device states the opposite of the truth.
    expect(conflict).toContain("conflict from phone");
    expect(vault.text(conflict!)).toBe("title: from the phone\n");
    expect(vault.text("note.md")).toBe("title: from the laptop\n");
  });
});

describe("status", () => {
  it("reports syncing then synced", async () => {
    const seen: string[] = [];
    vault.put("a.md", "alpha");
    const session = new PassphraseSession({} as never);
    session.configure({ read: async () => wrappedKey, write: async () => {} }, { ask: async () => PASSPHRASE });
    const engine = new SyncEngine({
      session, repo, index, vault,
      log: new DebugLog(() => false, () => []),
      getSettings: () => settings,
      notify: (m) => notices.push(m),
      registerInterval: () => {},
      onStatus: (s) => seen.push(s.kind),
    });

    await engine.requestSync("manual");

    expect(seen).toEqual(["syncing", "synced"]);
    expect(engine.currentStatus()).toMatchObject({ kind: "synced", changed: 1 });
  });

  it("reports an error without the token in the message", async () => {
    const seen: SyncStatus[] = [];
    settings = { ...settings, authToken: "github_pat_SECRETVALUE123456" };
    vault.put("a.md", "alpha");
    repo.push = async () => {
      throw new Error(`push to https://${settings.authToken}@github.com/x.git failed`);
    };
    const session = new PassphraseSession({} as never);
    session.configure({ read: async () => wrappedKey, write: async () => {} }, { ask: async () => PASSPHRASE });
    const engine = new SyncEngine({
      session, repo, index, vault,
      log: new DebugLog(() => false, () => []),
      getSettings: () => settings,
      notify: (m) => notices.push(m),
      registerInterval: () => {},
      onStatus: (s) => seen.push(s),
    });

    await engine.requestSync("manual");

    const error = seen.find((s) => s.kind === "error");
    expect(error).toBeDefined();
    // The status bar tooltip is user-visible, so it must be redacted too.
    expect(JSON.stringify(error)).not.toContain("SECRETVALUE");
  });
});

describe("mutex", () => {
  it("coalesces a trigger raised mid-cycle into one follow-up run", async () => {
    vault.put("a.md", "alpha");
    const engine = newEngine();

    const first = engine.requestSync("manual");
    // Both of these land while the first cycle is still running.
    await engine.requestSync("debounce");
    await engine.requestSync("debounce");
    await first;

    expect(repo.pushes).toBe(1);
  });
});
