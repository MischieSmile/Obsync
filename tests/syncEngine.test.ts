import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PassphraseSession,
  unwrapMasterKey,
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
import {
  EngineBusyError,
  SyncEngine,
  type SyncEngineDeps,
  type SyncStatus,
  type VaultIO,
} from "../src/syncEngine";
import { asDataAdapter, FakeAdapter } from "./fakeAdapter";
import {
  PNG_1X1,
  VALID_UTF8_BINARY,
  WITH_NULS,
  mergeableBinary,
  sameBytes,
  toHex,
} from "./binaryFixtures";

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

function newEngine(overrides: Partial<SyncEngineDeps> = {}) {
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
    ...overrides,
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

  /**
   * Content copied verbatim from the remote is not local work, and the hash index has
   * to agree — the same cycle then scans the vault and pushes anything it does not
   * recognise. Found in the desktop acceptance run of 2026-08-08: B pulled a new note
   * and immediately committed and pushed it straight back, same plaintext under fresh
   * ciphertext. At scale a device joining an N-note vault re-uploads all N.
   */
  it("does not push back a note it just pulled", async () => {
    vault.put("mine.md", "mine");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;

    repo.remote = await makeRemoteCommit({ "theirs.md": "from the other device" }, base);
    const outcome = await newEngine().runCycle("manual");

    expect(vault.text("theirs.md")).toBe("from the other device");
    expect(outcome.pulled).toBe(1);
    expect(outcome.changed, "the pulled note must not count as a local change").toBe(0);
    expect(outcome.pushed, "nothing of our own changed, so there is nothing to push").toBe(false);
  });

  it("does not push back a remote-wins overwrite either", async () => {
    vault.put("shared.md", "v1");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;

    repo.remote = await makeRemoteCommit({ "shared.md": "v2 from elsewhere" }, base);
    const outcome = await newEngine().runCycle("manual");

    expect(vault.text("shared.md")).toBe("v2 from elsewhere");
    expect(outcome.changed).toBe(0);
    expect(outcome.pushed).toBe(false);
  });

  /**
   * The third branch that ends with the vault agreeing with the remote. `new-locally`
   * and `remote-wins` both recorded the index; `identical` only logged, so the note
   * stayed unrecorded, the next full-vault scan called it changed, and it was
   * re-encrypted and pushed even though the remote already held identical bytes.
   *
   * Observed on Android 2026-08-08: a device rejoining with a cold index took all 305
   * notes back as `identical` and then re-encrypted and re-pushed every one of them.
   * Costs nothing but time and battery — but on a phone that is a full vault re-encrypt.
   */
  it("records a note whose bytes already match the remote instead of re-pushing it", async () => {
    vault.put("mine.md", "mine");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;
    const pushesBefore = repo.pushes;

    // The note arrives from the remote with content this device already holds, and the
    // index does not know it: a cold index, or the same note created on both devices.
    vault.put("shared.md", "identical on both sides\n");
    repo.remote = await makeRemoteCommit({ "shared.md": "identical on both sides\n" }, base);

    const outcome = await newEngine().runCycle("manual");

    expect(vault.text("shared.md"), "the vault is untouched — the bytes already agreed").toBe(
      "identical on both sides\n"
    );
    expect(outcome.changed, "bytes already on the remote are not local work").toBe(0);
    expect(outcome.pushed).toBe(false);
    expect(repo.pushes, "a re-push of identical ciphertext is pure waste").toBe(pushesBefore);
    expect(
      await index.hasChanged("shared.md", bytes("identical on both sides\n")),
      "the index must now know this note is synced"
    ).toBe(false);
  });

  it("STILL pushes a merge result, which the remote does not have", async () => {
    // The other half of the contract: merged and conflict outcomes are genuine local
    // work. Marking those synced would strand them — the whole point of the guard.
    vault.put("note.md", "line one\nline two\nline three\n");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;

    repo.remote = await makeRemoteCommit({ "note.md": "line one\nline two\nline three\nline four\n" }, base);
    vault.put("note.md", "line zero\nline one\nline two\nline three\n");

    const outcome = await newEngine().runCycle("manual");

    expect(outcome.changed).toBe(1);
    expect(outcome.pushed).toBe(true);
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

/**
 * Measured on Android: suspending the WebView froze a cycle mid-flight, and it held
 * the engine mutex until the screen came back on. A request left waiting on a socket
 * the OS has torn down may never settle at all, which would wedge syncing for the rest
 * of the session. These cover the recovery, and — more importantly — that the cycle we
 * gave up on cannot corrupt anything when it eventually wakes.
 */
describe("suspend safety", () => {
  const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /**
   * Poll rather than sleep a fixed amount. Unlocking runs a real Argon2id KDF (~250 ms
   * here), so fixed sleeps make these tests race the KDF and fail intermittently.
   */
  async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("timed out waiting for condition");
      await tick(5);
    }
  }

  /** A promise that never settles until released, i.e. a frozen network call. */
  function hang(): { promise: Promise<void>; release: () => void } {
    let release: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  }

  it("reclaims the mutex from a hung cycle so the next cycle can converge", async () => {
    vault.put("a.md", "alpha");
    const engine = newEngine({ watchdogMs: 30 });

    const frozen = hang();
    repo.fetchRemote = async () => {
      await frozen.promise;
      return { remoteOid: null, remoteMoved: false };
    };

    const stuck = engine.requestSync("manual");
    await tick(150); // the watchdog fires in here

    // The real proof the mutex was released: a NEW cycle actually runs. If the flag
    // were still set, this would be silently coalesced into `queued` and push nothing.
    repo.fetchRemote = async () => ({ remoteOid: repo.remote, remoteMoved: false });
    await engine.requestSync("manual");

    expect(repo.pushes).toBe(1);
    expect(decoder.decode(await decryptBytes(await repo.readBlob("a.md.gpg"), vaultKey))).toBe("alpha");

    // Now let the abandoned cycle wake up. It must unwind, not push a second time.
    frozen.release();
    await stuck;
    await tick(20);
    expect(repo.pushes).toBe(1);
  });

  it("does not let an abandoned cycle record stale index entries after its push", async () => {
    vault.put("a.md", "alpha");
    const engine = newEngine({ watchdogMs: 30 });

    // Hang AFTER the push lands: the dangerous window, because the cycle is one step
    // away from writing "a.md is synced" into the index.
    const frozen = hang();
    repo.push = async () => {
      repo.pushes++;
      await frozen.promise;
    };

    const stuck = engine.requestSync("manual");
    // Wait until the push has actually been entered and is hanging. Sleeping a fixed
    // amount instead would race the Argon2 unlock, which the watchdog deliberately
    // does not count, and the watchdog would never get a chance to fire.
    await waitFor(() => repo.pushes === 1);
    await tick(120); // now let the watchdog declare the cycle dead
    frozen.release();
    await stuck;

    // Marking it synced here would be a stale claim, and the note would silently stop
    // syncing until it was edited again. Better to redo the work.
    expect(index.get("a.md")).toBeUndefined();

    repo.push = async () => {
      repo.pushes++;
    };
    const outcome = await engine.runCycle("manual");

    expect(outcome.changed).toBe(1); // redone rather than skipped
    expect(index.get("a.md")).toBeDefined();
  });

  it("leaves the vault intact when a cycle is abandoned mid-pull", async () => {
    // Local edit plus a divergent remote edit, so integrateRemote has real work.
    vault.put("note.md", "local edit\n");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;
    vault.put("note.md", "local edit\nlocal second line\n");
    repo.remote = await makeRemoteCommit({ "note.md": "remote edit\n" }, base);

    const engine = newEngine({ watchdogMs: 25 });
    const frozen = hang();
    repo.fetchRemote = async () => {
      await frozen.promise;
      return { remoteOid: repo.remote, remoteMoved: true };
    };

    const stuck = engine.requestSync("manual");
    await tick(150);
    frozen.release();
    await stuck;

    // A sync bug must never destroy a note: the local text survives untouched.
    expect(vault.text("note.md")).toBe("local edit\nlocal second line\n");

    // And the next cycle still reconciles both sides rather than being stuck.
    repo.fetchRemote = async () => ({ remoteOid: repo.remote, remoteMoved: true });
    await newEngine().runCycle("manual");
    expect(vault.text("note.md")).toContain("local second line");
  });

  it("supersedes a cycle left stalled across a suspend when the app resumes", async () => {
    vault.put("a.md", "alpha");
    // Watchdog deliberately long, so only the resume path can rescue this.
    const engine = newEngine({ watchdogMs: 60_000, stallResumeMs: 20, });

    const frozen = hang();
    repo.fetchRemote = async () => {
      await frozen.promise;
      return { remoteOid: null, remoteMoved: false };
    };

    const stuck = engine.requestSync("manual");
    await tick(60);

    engine.onAppResume();

    repo.fetchRemote = async () => ({ remoteOid: repo.remote, remoteMoved: false });
    await engine.requestSync("manual");
    expect(repo.pushes).toBe(1);

    frozen.release();
    await stuck;
    await tick(20);
    expect(repo.pushes).toBe(1);
  });

  it("does not abandon a cycle that is merely waiting for the passphrase", async () => {
    vault.put("a.md", "alpha");
    const session = new PassphraseSession({} as never);
    const frozen = hang();
    session.configure(
      { read: async () => wrappedKey, write: async () => {} },
      {
        // A user staring at the modal for longer than the watchdog window.
        ask: async () => {
          await frozen.promise;
          return PASSPHRASE;
        },
      }
    );
    const engine = newEngine({ session, watchdogMs: 30 });

    const pending = engine.requestSync("manual");
    await tick(150); // comfortably past the watchdog

    frozen.release();
    await pending;

    // The cycle must have survived and completed, not been declared dead.
    expect(repo.pushes).toBe(1);
    expect(engine.currentStatus().kind).toBe("synced");
  });
});

/**
 * Measured on Android: the WebView freezes while suspended, so `setTimeout` stops
 * advancing. A cycle ran 337 s against a 300 s watchdog and the watchdog never fired.
 * The watchdog must therefore treat its own timer as a hint and the wall clock as the
 * authority. These drive the tick directly with a faked clock, because reproducing a
 * frozen timer honestly is not possible in-process.
 */
describe("watchdog wall-clock correctness", () => {
  // A faked Date.now must never outlive its test: an assertion that throws before
  // mockRestore() would otherwise silently corrupt every test that follows.
  afterEach(() => vi.restoreAllMocks());

  const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("timed out waiting for condition");
      await tick(5);
    }
  }

  function hang(): { promise: Promise<void>; release: () => void } {
    let release: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  }

  /** Start a cycle that hangs in fetch, and return the engine plus a release handle. */
  async function startHungCycle(watchdogMs: number) {
    vault.put("a.md", "alpha");
    // Long enough that the real timer never fires during the test: every watchdog
    // decision here comes from the explicit ticks below.
    const engine = newEngine({ watchdogMs });
    const frozen = hang();
    repo.fetchRemote = async () => {
      await frozen.promise;
      return { remoteOid: null, remoteMoved: false };
    };
    const pending = engine.requestSync("manual");
    await waitFor(() => (engine as unknown as { running: boolean }).running === true);
    return { engine, frozen, pending };
  }

  it("re-arms instead of abandoning when its timer fires before the wall clock agrees", async () => {
    const { engine, frozen, pending } = await startHungCycle(100_000);
    const internals = engine as unknown as { running: boolean; cycleStartedAt: number; onWatchdogTick(): void };
    const startedAt = internals.cycleStartedAt;
    const clock = vi.spyOn(Date, "now");

    // The page was frozen: the timer fires, but only 1 s of real time has passed.
    clock.mockReturnValue(startedAt + 1_000);
    internals.onWatchdogTick();
    expect(internals.running).toBe(true); // must NOT reap a healthy cycle

    clock.mockRestore();
    frozen.release();
    await pending;
  });

  it("still abandons after firing early twice, once the wall clock passes the bound", async () => {
    const { engine, frozen, pending } = await startHungCycle(100_000);
    const internals = engine as unknown as { running: boolean; cycleStartedAt: number; onWatchdogTick(): void };
    const startedAt = internals.cycleStartedAt;
    const clock = vi.spyOn(Date, "now");

    // Two early fires in a row — the re-arm must not become a loop that never converges.
    clock.mockReturnValue(startedAt + 1_000);
    internals.onWatchdogTick();
    expect(internals.running).toBe(true);

    clock.mockReturnValue(startedAt + 2_000);
    internals.onWatchdogTick();
    expect(internals.running).toBe(true);

    // Now the deadline really has passed.
    clock.mockReturnValue(startedAt + 100_001);
    internals.onWatchdogTick();
    expect(internals.running).toBe(false); // reaped

    clock.mockRestore();
    frozen.release();
    await pending;
  });

  it("reaps on resume when the wall clock passed the bound while the timer was frozen", async () => {
    // stallResumeMs is pushed out of reach so ONLY the watchdog-elapsed check can fire.
    // This is the case the device hit: 337 s elapsed, timer frozen, never fired.
    vault.put("a.md", "alpha");
    const engine = newEngine({ watchdogMs: 100_000, stallResumeMs: Number.MAX_SAFE_INTEGER });
    const frozen = hang();
    repo.fetchRemote = async () => {
      await frozen.promise;
      return { remoteOid: null, remoteMoved: false };
    };
    const pending = engine.requestSync("manual");
    const internals = engine as unknown as { running: boolean; cycleStartedAt: number };
    await waitFor(() => internals.running === true);

    const clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(internals.cycleStartedAt + 100_001);
    engine.onAppResume();

    expect(internals.running).toBe(false);

    clock.mockRestore();
    frozen.release();
    await pending;
  });

  it("does not reap a cycle parked on the passphrase modal, however long the tick waits", async () => {
    vault.put("a.md", "alpha");
    const session = new PassphraseSession({} as never);
    const frozen = hang();
    session.configure(
      { read: async () => wrappedKey, write: async () => {} },
      { ask: async () => { await frozen.promise; return PASSPHRASE; } }
    );
    const engine = newEngine({ session, watchdogMs: 100_000 });
    const internals = engine as unknown as { awaitingPassphrase: boolean; running: boolean; cycleStartedAt: number; onWatchdogTick(): void };

    const pending = engine.requestSync("manual");
    await waitFor(() => internals.awaitingPassphrase === true);

    // Even with the clock far past the bound, a modal wait is not a hang.
    const clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(internals.cycleStartedAt + 10_000_000);
    internals.onWatchdogTick();
    expect(internals.running).toBe(true);
    clock.mockRestore();

    frozen.release();
    await pending;
    expect(repo.pushes).toBe(1);
  });
});

describe("app lifecycle", () => {
  const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("timed out waiting for condition");
      await tick(5);
    }
  }

  it("schedules a resume sync through the debounce instead of firing immediately", async () => {
    settings = { ...settings, debounceSeconds: 0.05 };
    vault.put("a.md", "alpha");
    const engine = newEngine();

    engine.onAppResume();
    expect(repo.pushes).toBe(0); // not immediate: app-switching must not hammer sync

    await waitFor(() => repo.pushes === 1);
  });

  it("pushes pending work when the app goes to the background", async () => {
    vault.put("a.md", "alpha");
    const engine = newEngine();
    // Unlock first. A background push is not one of the three prompting triggers, so
    // this path only applies to an already-unlocked vault — which is the real situation
    // for someone who has been editing. Starting locked would test nothing useful.
    await engine.requestSync("manual");
    const before = repo.pushes;

    vault.put("a.md", "alpha edited");
    engine.markDirty("a.md");
    engine.onAppHide();

    await waitFor(() => repo.pushes === before + 1);
  });

  it("does not push, or prompt, on background while locked", async () => {
    vault.put("a.md", "alpha");
    const prompts: string[] = [];
    const session = new PassphraseSession({} as never);
    session.configure(
      { read: async () => wrappedKey, write: async () => {} },
      { ask: async () => { prompts.push("asked"); return PASSPHRASE; } }
    );
    const engine = newEngine({ session });
    engine.markDirty("a.md");

    engine.onAppHide();
    await tick(150);

    // Backgrounding must never raise a modal: the user is leaving the app.
    expect(prompts).toEqual([]);
    expect(repo.pushes).toBe(0);
  });

  it("starts no cycle on background when there is nothing pending", async () => {
    const engine = newEngine();

    engine.onAppHide();
    await tick(100);

    // Starting a cycle on every app switch would add hang exposure for no benefit.
    expect(repo.pushes).toBe(0);
    expect(engine.currentStatus().kind).toBe("idle");
  });
});

/**
 * Auto-lock (G3). `autoLockMinutes` shipped as a settings control that did nothing;
 * this is the implementation. The clock discipline mirrors the watchdog for the same
 * measured reason — a frozen WebView stops advancing setTimeout — so the deadline is an
 * absolute wall-clock instant checked two independent ways.
 */
describe("auto-lock", () => {
  // A faked Date.now must never outlive its test: an assertion that throws before
  // mockRestore() would otherwise silently corrupt every test that follows.
  afterEach(() => vi.restoreAllMocks());

  const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("timed out waiting for condition");
      await tick(5);
    }
  }

  function hang(): { promise: Promise<void>; release: () => void } {
    let release: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  }

  /** minutes, so 0.001 = 60 ms. Keeps the production unit honest in tests. */
  function lockEngine(autoLockMinutes: number, overrides: Partial<SyncEngineDeps> = {}) {
    settings = { ...settings, autoLockMinutes };
    const prompts: string[] = [];
    const session = new PassphraseSession({} as never);
    session.configure(
      { read: async () => wrappedKey, write: async () => {} },
      {
        ask: async () => {
          prompts.push("asked");
          return PASSPHRASE;
        },
      }
    );
    const engine = newEngine({ session, ...overrides });
    type Internals = {
      autoLockDeadlineAt: number | null;
      lockPending: boolean;
      running: boolean;
      onAutoLockTick(): void;
    };
    return { engine, session, prompts, internals: engine as unknown as Internals };
  }

  it("zeroes the master key, not merely the passphrase, when the deadline expires", async () => {
    const { engine, session } = lockEngine(0.001);
    vault.put("a.md", "alpha");
    await engine.requestSync("manual");
    expect(session.isUnlocked()).toBe(true);

    // Hold the actual buffer: dropping the reference alone would leave key material
    // sitting in memory, which is the whole point of wiping.
    const keyBytes = (session as unknown as { key: { data: Uint8Array } }).key.data;
    expect(keyBytes.some((b) => b !== 0)).toBe(true);

    await waitFor(() => !session.isUnlocked());

    expect(Array.from(keyBytes).every((b) => b === 0)).toBe(true);
    expect(engine.currentStatus().kind).toBe("locked");
  });

  /**
   * Turning the setting on has to arm the deadline THEN, not at the next vault edit.
   *
   * Found on desktop 2026-08-08: restartScheduler re-arms the interval and the debounce
   * but never touched auto-lock, whose deadline is set only by noteUserActivity. So
   * "enable auto-lock and walk away" — the exact situation the setting exists for —
   * left the vault unlocked indefinitely. Second instance of the read-once defect class
   * after the safety interval, which is why the whole settings surface was swept.
   */
  it("arms the deadline when auto-lock is switched ON, with no user activity after", async () => {
    const { engine, session } = lockEngine(0); // off to begin with
    vault.put("a.md", "alpha");
    await engine.requestSync("manual");
    expect(session.isUnlocked()).toBe(true);

    // The user enables it in settings and then touches nothing: no edit, no sync.
    settings = { ...settings, autoLockMinutes: 0.001 };
    engine.applyAutoLockSetting();

    await waitFor(() => !session.isUnlocked());
    expect(engine.currentStatus().kind).toBe("locked");
  });

  it("disarms an armed deadline when auto-lock is switched OFF", async () => {
    const { engine, session } = lockEngine(0.02); // 1.2 s, long enough to cancel
    vault.put("a.md", "alpha");
    await engine.requestSync("manual");
    expect(session.isUnlocked()).toBe(true);

    settings = { ...settings, autoLockMinutes: 0 };
    engine.applyAutoLockSetting();

    // Well past the original deadline. A stale timer firing here would be the mirror of
    // the interval bug: a control that keeps acting after being turned off.
    await tick(1500);
    expect(session.isUnlocked(), "switching auto-lock off must cancel the pending lock").toBe(true);
  });

  it("silently skips scheduled cycles while locked — no work, no modal, no notice", async () => {
    const { engine, session, prompts } = lockEngine(0.001);
    vault.put("a.md", "alpha");
    await engine.requestSync("manual");
    await waitFor(() => !session.isUnlocked());

    const pushesBefore = repo.pushes;
    const promptsBefore = prompts.length;
    const noticesBefore = notices.length;

    vault.put("a.md", "edited while locked");
    engine.markDirty("a.md");
    await engine.requestSync("interval");
    await engine.requestSync("debounce");
    await engine.requestSync("background");

    expect(repo.pushes).toBe(pushesBefore);
    expect(prompts.length).toBe(promptsBefore); // the modal must not ambush an idle user
    expect(notices.length).toBe(noticesBefore); // nor may Notices pile up
  });

  it("prompts again on a manual sync after locking, and the edit made while locked syncs", async () => {
    const { engine, session, prompts } = lockEngine(0.001);
    vault.put("a.md", "alpha");
    await engine.requestSync("manual");
    await waitFor(() => !session.isUnlocked());

    vault.put("a.md", "edited while locked");
    engine.markDirty("a.md");
    const promptsBefore = prompts.length;

    await engine.requestSync("manual");

    expect(prompts.length).toBe(promptsBefore + 1);
    expect(session.isUnlocked()).toBe(true);
    // Dirty state accumulated while locked is not lost.
    expect(decoder.decode(await decryptBytes(await repo.readBlob("a.md.gpg"), vaultKey))).toBe(
      "edited while locked"
    );
  });

  it("re-bases the deadline on a user edit but never on a scheduled cycle", async () => {
    const { engine, internals } = lockEngine(0.05); // 3 s: long enough to observe
    vault.put("a.md", "alpha");
    await engine.requestSync("manual");
    const afterUnlock = internals.autoLockDeadlineAt!;

    await tick(30);
    engine.markDirty("a.md"); // USER activity
    const afterEdit = internals.autoLockDeadlineAt!;
    expect(afterEdit).toBeGreaterThan(afterUnlock);

    await tick(30);
    await engine.requestSync("interval"); // PLUGIN activity
    const afterInterval = internals.autoLockDeadlineAt!;

    // The whole point: a machine left alone but still syncing on a schedule must still
    // lock. If background work re-based the deadline, it never would.
    expect(afterInterval).toBe(afterEdit);
  });

  it("does not count the engine's own vault writes as user activity", async () => {
    const { engine, internals } = lockEngine(0.05);
    vault.put("a.md", "alpha");
    await engine.requestSync("manual");

    const frozen = hang();
    repo.fetchRemote = async () => {
      await frozen.promise;
      return { remoteOid: null, remoteMoved: false };
    };
    const pending = engine.requestSync("manual");
    await waitFor(() => internals.running === true);
    const during = internals.autoLockDeadlineAt!;

    // integrateRemote writes into the vault, and those writes come back through the
    // same watcher that reports user edits. They must not extend the window.
    await tick(20);
    engine.markDirty("a.md");
    expect(internals.autoLockDeadlineAt).toBe(during);

    frozen.release();
    await pending;
  });

  it("re-arms instead of locking when its timer fires before the wall clock agrees", async () => {
    const { engine, session, internals } = lockEngine(2); // 120 s: real timer never fires here
    vault.put("a.md", "alpha");
    await engine.requestSync("manual");
    const deadline = internals.autoLockDeadlineAt!;

    const clock = vi.spyOn(Date, "now");

    // Frozen page: the timer fires, but the window has not actually elapsed.
    clock.mockReturnValue(deadline - 60_000);
    internals.onAutoLockTick();
    expect(session.isUnlocked()).toBe(true);

    // Fires early a second time — the re-arm must converge, not loop forever unlocked.
    clock.mockReturnValue(deadline - 30_000);
    internals.onAutoLockTick();
    expect(session.isUnlocked()).toBe(true);

    clock.mockReturnValue(deadline + 1);
    internals.onAutoLockTick();
    expect(session.isUnlocked()).toBe(false);

    clock.mockRestore();
  });

  it("locks the instant the app resumes if the deadline passed while the timer was frozen", async () => {
    const { engine, session, internals } = lockEngine(2);
    vault.put("a.md", "alpha");
    await engine.requestSync("manual");
    const deadline = internals.autoLockDeadlineAt!;

    // A phone asleep for two hours: the timer never ran, so only the wall-clock check
    // on resume can save us.
    const clock = vi.spyOn(Date, "now");
    clock.mockReturnValue(deadline + 2 * 60 * 60_000);

    engine.onAppResume();

    // Synchronously locked on return, before any resume-scheduled work exists.
    expect(session.isUnlocked()).toBe(false);
    expect(engine.currentStatus().kind).toBe("locked");
    clock.mockRestore();
  });

  it("defers the wipe until an in-flight cycle settles", async () => {
    const { engine, session, internals } = lockEngine(0.001);
    vault.put("a.md", "alpha");
    await engine.requestSync("manual");
    expect(session.isUnlocked()).toBe(true);

    const frozen = hang();
    repo.fetchRemote = async () => {
      await frozen.promise;
      return { remoteOid: null, remoteMoved: false };
    };
    vault.put("a.md", "edited");
    engine.markDirty("a.md");
    const pending = engine.requestSync("manual");
    await waitFor(() => internals.running === true);

    await tick(200); // the 60 ms deadline expires while the cycle holds the key

    // Wiping here would fail the cycle and could leave the shadow tree half-staged.
    expect(session.isUnlocked()).toBe(true);
    expect(internals.lockPending).toBe(true);

    frozen.release();
    await pending;

    await waitFor(() => !session.isUnlocked());
    expect(engine.currentStatus().kind).toBe("locked");
  });

  it("stays silent when the user dismisses the passphrase modal", async () => {
    settings = { ...settings, autoLockMinutes: 0 };
    const session = new PassphraseSession({} as never);
    session.configure(
      { read: async () => wrappedKey, write: async () => {} },
      { ask: async () => null } // user taps Cancel
    );
    const engine = newEngine({ session });
    vault.put("a.md", "alpha");

    await engine.requestSync("resume");

    // Dismissing is a decision, not a fault: no "sync failed" nagging on every resume.
    expect(notices).toEqual([]);
    expect(engine.currentStatus().kind).toBe("locked");
    expect(session.isUnlocked()).toBe(false);
  });

  it("never locks when autoLockMinutes is 0", async () => {
    const { engine, session, internals } = lockEngine(0);
    vault.put("a.md", "alpha");
    await engine.requestSync("manual");

    expect(session.isUnlocked()).toBe(true);
    expect(internals.autoLockDeadlineAt).toBeNull();

    await tick(150);
    expect(session.isUnlocked()).toBe(true);
  });
});

/**
 * Compact history rewrites the remote's history to a single root commit. Every OTHER
 * device then fetches a tip that shares no ancestry with anything it has. Design intent
 * (CLAUDE.md) is content-level convergence: adopt the new history, then let the
 * plaintext pipeline — hash index, base snapshots, diff3 — reconcile the vault. The
 * plaintext index and bases are the source of truth, never git ancestry.
 */
describe("recovering from a rewritten remote", () => {
  /** Squash the shadow repo to a root commit holding `files`, then rewind. */
  async function makeSquashedRemote(
    files: Record<string, string>,
    restoreTo: string | null
  ): Promise<string> {
    for (const path of await repo.listTrackedFiles()) await repo.deleteWorkingFile(path);
    for (const [path, content] of Object.entries(files)) {
      await repo.writeWorkingFile(`${path}.gpg`, await encryptBytes(bytes(content), vaultKey));
    }
    const oid = await repo.squashAllHistory("compact 2026-08-07T00:00:00.000Z [other-device]");
    if (restoreTo) await repo.resetTo(restoreTo);
    return oid;
  }

  it("resets onto the rewritten history and converges when nothing is dirty", async () => {
    vault.put("a.md", "alpha");
    vault.put("b.md", "beta");
    await newEngine().runCycle("manual");
    const beforeSquash = (await repo.headOid())!;

    repo.remote = await makeSquashedRemote({ "a.md": "alpha", "b.md": "beta" }, beforeSquash);

    const outcome = await newEngine().runCycle("manual");

    // Adopted the new root commit; no ancestry survived, and nothing was lost.
    expect(await repo.headOid()).toBe(repo.remote);
    expect(outcome.conflicts).toEqual([]);
    expect(vault.text("a.md")).toBe("alpha");
    expect(vault.text("b.md")).toBe("beta");
  });

  it("pushes local dirty notes back on top of the rewritten history", async () => {
    vault.put("a.md", "alpha");
    await newEngine().runCycle("manual");
    const beforeSquash = (await repo.headOid())!;

    // Another device compacted while we had an unpushed edit.
    repo.remote = await makeSquashedRemote({ "a.md": "alpha" }, beforeSquash);
    vault.put("fresh.md", "written while the remote was being rewritten");

    const outcome = await newEngine().runCycle("manual");

    expect(outcome.changed).toBe(1);
    expect(outcome.committed).toBe(true);
    // The new commit descends from the rewritten root, so this is an ordinary push.
    expect(await repo.isAncestor(repo.remote!, (await repo.headOid())!)).toBe(true);
    expect(
      decoder.decode(await decryptBytes(await repo.readBlob("fresh.md.gpg"), vaultKey))
    ).toBe("written while the remote was being rewritten");
  });

  it("keeps both versions when a note diverged from the pre-squash content", async () => {
    vault.put("note.md", "line one\nline two\n");
    await newEngine().runCycle("manual");
    const beforeSquash = (await repo.headOid())!;

    // Their edit is what got compacted; ours never left this device.
    repo.remote = await makeSquashedRemote({ "note.md": "their rewrite\n" }, beforeSquash);
    vault.put("note.md", "our rewrite\n");

    const outcome = await newEngine().runCycle("manual");

    expect(outcome.conflicts).toEqual(["note.md"]);
    // Ours stays put; theirs is parked alongside. Neither is destroyed by the rewrite.
    expect(vault.text("note.md")).toBe("our rewrite\n");
    const conflictFile = [...vault.files.keys()].find((p) => p.includes("conflict from"));
    expect(conflictFile).toBeDefined();
    expect(vault.text(conflictFile!)).toBe("their rewrite\n");
  });

  it("reclaims a synced note the rewritten history no longer contains", async () => {
    vault.put("a.md", "alpha");
    vault.put("stranded.md", "must not vanish");
    await newEngine().runCycle("manual");
    const beforeSquash = (await repo.headOid())!;

    // The squash dropped stranded.md. We cannot tell "deleted elsewhere" from "never
    // arrived" — the history that would say so is exactly what was destroyed.
    repo.remote = await makeSquashedRemote({ "a.md": "alpha" }, beforeSquash);

    await newEngine().runCycle("manual");

    // Still in the vault, and pushed back rather than silently stranded: the index
    // would otherwise call it synced while the shadow tree had no blob for it.
    expect(vault.text("stranded.md")).toBe("must not vanish");
    expect(
      decoder.decode(await decryptBytes(await repo.readBlob("stranded.md.gpg"), vaultKey))
    ).toBe("must not vanish");
    expect(index.get("stranded.md")).toBeDefined();
  });

  it("treats ordinary divergence as a merge, not a rewrite", async () => {
    vault.put("shared.md", "base\n");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;

    // A normal second-device commit: shares ancestry, so it must NOT be classified as
    // a rewrite. This is the discriminator's other side.
    repo.remote = await makeRemoteCommit({ "shared.md": "base\ntheirs\n" }, base);

    const outcome = await newEngine().runCycle("manual");

    expect(outcome.pulled).toBe(1);
    expect(outcome.conflicts).toEqual([]);
    expect(vault.text("shared.md")).toBe("base\ntheirs\n");
  });

  it("treats a first sync against an empty remote as neither", async () => {
    vault.put("a.md", "alpha");
    repo.remote = null; // zero refs: not an error, and not a rewrite

    const outcome = await newEngine().runCycle("manual");

    expect(outcome.changed).toBe(1);
    expect(outcome.committed).toBe(true);
    expect(outcome.conflicts).toEqual([]);
  });
});

describe("compact history command", () => {
  function hang(): { promise: Promise<void>; release: () => void } {
    let release: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { promise, release };
  }

  it("squashes to a single root commit and force-pushes", async () => {
    vault.put("a.md", "alpha");
    const engine = newEngine();
    await engine.requestSync("manual");
    const before = (await repo.headOid())!;
    repo.remote = before;

    const oid = await engine.compactHistory();

    expect(await repo.headOid()).toBe(oid);
    expect(await repo.findMergeBase(before, oid)).toBeNull();
    // Content survives the rewrite.
    expect(decoder.decode(await decryptBytes(await repo.readBlob("a.md.gpg", oid), vaultKey))).toBe("alpha");
  });

  it("needs no unlocked session: it only rewrites ciphertext already on disk", async () => {
    vault.put("a.md", "alpha");
    const engine = newEngine();
    await engine.requestSync("manual");
    repo.remote = (await repo.headOid())!;

    engine.lock();
    expect(engine.isLocked()).toBe(true);

    await expect(engine.compactHistory()).resolves.toBeTruthy();
    expect(engine.isLocked()).toBe(true); // and it did not silently prompt to unlock
  });

  it("refuses to run while a sync cycle holds the mutex", async () => {
    vault.put("a.md", "alpha");
    const engine = newEngine();
    const frozen = hang();
    repo.fetchRemote = async () => {
      await frozen.promise;
      return { remoteOid: null, remoteMoved: false };
    };

    const pending = engine.requestSync("manual");
    await new Promise((r) => setTimeout(r, 30));

    // A squash racing a sync could force-push a half-staged tree.
    await expect(engine.compactHistory()).rejects.toThrow(EngineBusyError);

    frozen.release();
    await pending;
  });

  it("refuses to compact from a stale local state", async () => {
    vault.put("a.md", "alpha");
    const engine = newEngine();
    await engine.requestSync("manual");
    const mine = (await repo.headOid())!;

    // Someone else pushed after our last sync. Force-pushing our tree over theirs would
    // destroy their commits, so this must refuse rather than "succeed".
    repo.remote = await makeRemoteCommit({ "theirs.md": "from elsewhere" }, mine);

    await expect(engine.compactHistory()).rejects.toThrow(/Sync before compacting/);
  });
});

/**
 * The rewrite discriminator, asserted directly rather than only through its effects.
 *
 * Over-classifying happens to be harmless today — reclaiming does nothing when the
 * remote tree is complete — so the side effects alone cannot catch a discriminator that
 * fires too eagerly. These pin the classification itself, in both directions.
 */
describe("rewritten-remote discrimination", () => {
  function loggingEngine() {
    const session = new PassphraseSession({} as never);
    session.configure(
      { read: async () => wrappedKey, write: async () => {} },
      { ask: async () => PASSPHRASE }
    );
    const log = new DebugLog(() => true, () => [], () => {});
    return { engine: newEngine({ session, log }), log };
  }

  it("reports a rewrite when the remote shares no ancestry", async () => {
    vault.put("a.md", "alpha");
    await newEngine().runCycle("manual");
    const before = (await repo.headOid())!;
    for (const path of await repo.listTrackedFiles()) await repo.deleteWorkingFile(path);
    await repo.writeWorkingFile("a.md.gpg", await encryptBytes(bytes("alpha"), vaultKey));
    repo.remote = await repo.squashAllHistory("compact [other]");
    await repo.resetTo(before);

    const { engine, log } = loggingEngine();
    await engine.runCycle("manual");

    expect(log.contents()).toContain("remote.rewritten");
  });

  it("does NOT report a rewrite for ordinary divergence", async () => {
    vault.put("shared.md", "base\n");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;
    repo.remote = await makeRemoteCommit({ "shared.md": "base\ntheirs\n" }, base);

    const { engine, log } = loggingEngine();
    await engine.runCycle("manual");

    // Someone else pushing first shares a merge base and is handled by
    // converge-then-push. Calling that a rewrite would be a false alarm.
    expect(log.contents()).toContain("remote.changes");
    expect(log.contents()).not.toContain("remote.rewritten");
  });

  // NOTE: the `localHead !== null` half of the discriminator (a fresh device, which
  // also has no merge base but is doing a first sync, not recovering from a rewrite)
  // is NOT unit-tested. This harness cannot model it faithfully: every "other device"
  // commit is made in the SAME object store and rewound, so a repo with no local
  // commits has no way to see a remote oid. Faking it produced a test that passed only
  // because the cycle errored first, which is worse than no test. It is covered by the
  // device session instead — the phone joins a compacted vault for real.
});

/**
 * Excluded means UNTRACKED, in both directions, never deleted.
 *
 * Found live on device 2026-08-07: excluding a folder that had ALREADY been synced made
 * the next cycle stage deletions for it, which removed the notes from the remote and
 * then trashed them on every other device. Data-loss class, hence release-blocking.
 * The index and base entries are FROZEN rather than dropped, so they can serve as the
 * resync baseline if the folder is un-excluded later.
 */
describe("excluded folders are untracked, not deleted", () => {
  it("stages ZERO deletions when an already-synced folder becomes excluded", async () => {
    vault.put("keep.md", "keep me");
    vault.put("Private/secret.md", "secret one");
    vault.put("Private/other.md", "secret two");
    await newEngine().runCycle("manual");
    expect(await repo.readBlobIfPresent("Private/secret.md.gpg")).not.toBeNull();

    // The exact live scenario: exclude a folder that is already on the remote.
    settings = { ...settings, excludedFolders: ["Private"] };
    const outcome = await newEngine().runCycle("manual");

    expect(outcome.deleted).toBe(0);
    // The blobs must still be on the remote, untouched.
    expect(await repo.readBlobIfPresent("Private/secret.md.gpg")).not.toBeNull();
    expect(await repo.readBlobIfPresent("Private/other.md.gpg")).not.toBeNull();
  });

  it("freezes the index entries of excluded notes rather than dropping them", async () => {
    vault.put("Private/secret.md", "secret one");
    await newEngine().runCycle("manual");
    const before = index.get("Private/secret.md");

    settings = { ...settings, excludedFolders: ["Private"] };
    await newEngine().runCycle("manual");

    // Frozen: still present and unchanged, so it can be the baseline on un-exclude.
    expect(index.get("Private/secret.md")).toEqual(before);
  });

  it("does not apply a remote edit to an excluded path", async () => {
    vault.put("Private/secret.md", "local text\n");
    vault.put("keep.md", "keep\n");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;
    repo.remote = await makeRemoteCommit({ "Private/secret.md": "remote rewrite\n" }, base);

    settings = { ...settings, excludedFolders: ["Private"] };
    await newEngine().runCycle("manual");

    // Untracked in BOTH directions: the remote's version must not land locally.
    expect(vault.text("Private/secret.md")).toBe("local text\n");
  });

  it("does not apply a remote DELETION to an excluded path", async () => {
    vault.put("Private/secret.md", "local text\n");
    vault.put("keep.md", "keep\n");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;
    repo.remote = await makeRemoteCommit({ "Private/secret.md": null }, base);

    settings = { ...settings, excludedFolders: ["Private"] };
    await newEngine().runCycle("manual");

    expect(vault.text("Private/secret.md")).toBe("local text\n");
    expect(vault.trashed.has("Private/secret.md")).toBe(false);
  });

  it("resyncs both directions when the folder is un-excluded", async () => {
    vault.put("Private/secret.md", "v1\n");
    await newEngine().runCycle("manual");

    settings = { ...settings, excludedFolders: ["Private"] };
    vault.put("Private/secret.md", "v2 edited while excluded\n");
    await newEngine().runCycle("manual");

    // Un-exclude: the ordinary scan diff, against the frozen index entry, picks it up.
    settings = { ...settings, excludedFolders: [] };
    const outcome = await newEngine().runCycle("manual");

    expect(outcome.changed).toBe(1);
    expect(
      decoder.decode(await decryptBytes(await repo.readBlob("Private/secret.md.gpg"), vaultKey))
    ).toBe("v2 edited while excluded\n");
  });

  it("does not reclaim an excluded note after a history rewrite", async () => {
    vault.put("keep.md", "keep\n");
    vault.put("Private/secret.md", "secret\n");
    await newEngine().runCycle("manual");
    const before = (await repo.headOid())!;

    // A rewritten remote that legitimately has no Private/ blobs.
    for (const path of await repo.listTrackedFiles()) await repo.deleteWorkingFile(path);
    await repo.writeWorkingFile("keep.md.gpg", await encryptBytes(bytes("keep\n"), vaultKey));
    repo.remote = await repo.squashAllHistory("compact [other]");
    await repo.resetTo(before);

    settings = { ...settings, excludedFolders: ["Private"] };
    await newEngine().runCycle("manual");

    // Absent from the remote because it is untracked, not because it was stranded.
    expect(index.get("Private/secret.md")).toBeDefined();
    expect(vault.text("Private/secret.md")).toBe("secret\n");
  });
});

/**
 * The scheduler must honour settings changes without a plugin reload. Measured on
 * device 2026-08-07: `intervalMinutes` was read once at load, so changing it did
 * nothing, and a stale 2-minute timer kept firing after it had been set to 0.
 */
describe("scheduler honours runtime settings changes", () => {
  const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("timed out waiting for condition");
      await tick(5);
    }
  }

  it("adopts a new interval value without a reload", async () => {
    settings = { ...settings, intervalMinutes: 60, debounceSeconds: 600 };
    vault.put("a.md", "alpha");
    const engine = newEngine();
    await engine.requestSync("manual"); // unlock, so interval cycles are not suppressed
    engine.startScheduler();
    const before = repo.pushes;

    // 0.002 min = 120 ms. The old behaviour kept the 60-minute timer from load.
    settings = { ...settings, intervalMinutes: 0.002 };
    engine.restartScheduler();
    vault.put("a.md", "edited");
    engine.markDirty("a.md");

    await waitFor(() => repo.pushes === before + 1, 20_000);
  }, 30_000);

  it("can turn the interval OFF at runtime", async () => {
    settings = { ...settings, intervalMinutes: 0.002, debounceSeconds: 600 };
    vault.put("a.md", "alpha");
    const engine = newEngine();
    await engine.requestSync("manual");
    engine.startScheduler();
    vault.put("a.md", "edit one");
    engine.markDirty("a.md");
    await waitFor(() => repo.pushes >= 2, 20_000);

    settings = { ...settings, intervalMinutes: 0 };
    engine.restartScheduler();
    const after = repo.pushes;

    // The live failure was a cancelled interval that kept firing anyway.
    vault.put("a.md", "edit two");
    engine.markDirty("a.md");
    await tick(900);
    expect(repo.pushes).toBe(after);
  }, 30_000);

  it("re-arms a pending debounce with the new delay", async () => {
    settings = { ...settings, debounceSeconds: 600, intervalMinutes: 0 };
    vault.put("a.md", "alpha");
    const engine = newEngine();
    await engine.requestSync("manual");
    const before = repo.pushes;

    vault.put("a.md", "edited");
    engine.markDirty("a.md"); // arms the 600 s debounce

    settings = { ...settings, debounceSeconds: 0.1 };
    engine.restartScheduler();

    await waitFor(() => repo.pushes === before + 1, 20_000);
  }, 30_000);
});

describe("status bar truthfulness while locked", () => {
  it("does not report 'synced' for a cycle skipped because the vault is locked", async () => {
    vault.put("a.md", "alpha");
    const session = new PassphraseSession({} as never);
    session.configure(
      { read: async () => wrappedKey, write: async () => {} },
      { ask: async () => PASSPHRASE }
    );
    const engine = newEngine({ session });

    await engine.requestSync("interval"); // locked + non-prompting => skipped

    // The live bug: "Obsync: synced 1m ago" while locked and nothing had synced.
    expect(engine.currentStatus().kind).toBe("locked");
  });

  it("reports pending when edits are waiting on an unlock", async () => {
    vault.put("a.md", "alpha");
    const engine = newEngine();
    await engine.requestSync("manual"); // unlock + sync
    vault.put("a.md", "edited");
    engine.markDirty("a.md");
    engine.lock();

    const status = engine.currentStatus();
    expect(status).toMatchObject({ kind: "locked", pending: true });
  });

  it("reports locked without pending when there is nothing waiting", async () => {
    vault.put("a.md", "alpha");
    const engine = newEngine();
    await engine.requestSync("manual");
    engine.lock();

    expect(engine.currentStatus()).toMatchObject({ kind: "locked", pending: false });
  });
});

describe("freeze is bookkeeping only", () => {
  const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("starts no network work when the page is frozen", async () => {
    vault.put("a.md", "alpha");
    const engine = newEngine();
    await engine.requestSync("manual");
    const before = repo.pushes;

    vault.put("a.md", "edited");
    engine.markDirty("a.md");
    engine.onAppFreeze();
    await tick(200);

    // freeze fires as execution stops; a request started here is guaranteed to stall.
    expect(repo.pushes).toBe(before);
  });
});

/**
 * Progress-aware supersession.
 *
 * The old rule superseded any cycle older than 30 s. That was tuned for hangs but fired
 * on health: measured on device, three ordinary app-switches during an 86 s initial sync
 * produced ZERO pushes, because each resume killed a healthy cycle and the next restarted
 * from zero. The rule is now "no PROGRESS for N seconds", with `checkpoint()` as the
 * heartbeat, so cycle duration no longer matters — only liveness.
 */
describe("progress-aware supersession", () => {
  const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function waitFor(predicate: () => boolean, timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error("timed out waiting for condition");
      await tick(5);
    }
  }

  /** Make every note read slow, so the cycle runs long while still checkpointing. */
  function slowVaultReads(perReadMs: number) {
    const original = vault.read.bind(vault);
    vault.read = async (path: string) => {
      await tick(perReadMs);
      return original(path);
    };
  }

  it("does NOT supersede a healthy long cycle, however often the app resumes", async () => {
    for (let i = 0; i < 60; i++) vault.put(`bulk/n${i}.md`, `note ${i}`);
    slowVaultReads(8); // ~0.5 s of reads, with a checkpoint per note

    // Far shorter than the cycle: without a heartbeat every resume would reap it.
    const engine = newEngine({ stallResumeMs: 40, watchdogMs: 120_000 });
    const internals = engine as unknown as { generation: number; running: boolean };

    const pending = engine.requestSync("manual");
    await waitFor(() => internals.running === true);
    const generationAtStart = internals.generation;

    // App-switch repeatedly while the cycle is genuinely working.
    for (let i = 0; i < 5; i++) {
      await tick(60);
      engine.onAppResume();
    }
    await pending;

    // Survived and finished: this is the livelock that used to make zero progress.
    expect(internals.generation).toBe(generationAtStart);
    expect(repo.pushes).toBe(1);
    expect(await repo.readBlobIfPresent("bulk/n59.md.gpg")).not.toBeNull();
  }, 40_000);

  it("still reaps a cycle that has genuinely stopped making progress", async () => {
    vault.put("a.md", "alpha");
    const engine = newEngine({ stallResumeMs: 40, watchdogMs: 120_000 });
    const internals = engine as unknown as { running: boolean };

    let release: () => void = () => {};
    const frozen = new Promise<void>((resolve) => {
      release = resolve;
    });
    repo.fetchRemote = async () => {
      await frozen;
      return { remoteOid: null, remoteMoved: false };
    };

    const stuck = engine.requestSync("manual");
    await waitFor(() => internals.running === true);
    await tick(150); // no checkpoints reached: genuinely stalled

    engine.onAppResume();
    expect(internals.running).toBe(false); // mutex reclaimed

    release();
    await stuck;
  }, 30_000);

  it("lets a fresh cycle converge after a stalled one is reaped", async () => {
    vault.put("a.md", "alpha");
    const engine = newEngine({ stallResumeMs: 40, watchdogMs: 120_000 });
    const internals = engine as unknown as { running: boolean };

    let release: () => void = () => {};
    const frozen = new Promise<void>((resolve) => {
      release = resolve;
    });
    repo.fetchRemote = async () => {
      await frozen;
      return { remoteOid: null, remoteMoved: false };
    };

    const stuck = engine.requestSync("manual");
    await waitFor(() => internals.running === true);
    await tick(150);
    engine.onAppResume();

    repo.fetchRemote = async () => ({ remoteOid: repo.remote, remoteMoved: false });
    await engine.requestSync("manual");
    expect(repo.pushes).toBe(1);

    release();
    await stuck;
  }, 30_000);
});

/**
 * Scoped staging only commits the paths the caller names. `.vault-key.gpg` is written
 * through `vaultKeyStore`, OUTSIDE the note set, so if the engine ever stops including
 * it a first sync would push notes with no key blob — and every other device would be
 * unable to unlock the vault it can see. Nothing else in the suite would notice.
 */
describe("scoped staging includes the vault key", () => {
  /**
   * Uses the REAL vaultKeyStore, not the suite's stub. The stub's `write` is a no-op, so
   * with it the key blob never reaches the working tree and this would pass vacuously.
   */
  function engineWithRealKeyStore() {
    const session = new PassphraseSession({} as never);
    session.configure(repo.vaultKeyStore(), { ask: async () => PASSPHRASE });
    return newEngine({ session });
  }

  it("commits .vault-key.gpg on a first sync", async () => {
    vault.put("a.md", "alpha");

    await engineWithRealKeyStore().runCycle("manual");

    const head = (await repo.headOid())!;
    expect(await repo.listTrackedFiles(head)).toContain(".vault-key.gpg");
    expect(await repo.readBlobIfPresent(".vault-key.gpg", head)).not.toBeNull();
  }, 30_000);

  it("keeps the key blob committed on later cycles that touch only notes", async () => {
    vault.put("a.md", "alpha");
    const engine = engineWithRealKeyStore();
    await engine.runCycle("manual");

    vault.put("b.md", "beta");
    await engine.runCycle("manual");

    // A scoped commit must not silently drop a path it did not name.
    const head = (await repo.headOid())!;
    expect(await repo.listTrackedFiles(head)).toContain(".vault-key.gpg");
  }, 30_000);
});

/**
 * Public repos leak every note TITLE and folder name, because filenames are plaintext
 * and mirrored 1:1. Contents stay encrypted, so this warns rather than forbids —
 * publishing an encrypted vault in the open is legitimate, just not by accident.
 *
 * The invariant that matters most is the one that is NOT about warning: an advisory
 * check must never be able to break a working setup. A Contents-only token can push but
 * cannot read repository metadata, and those users must sync exactly as before.
 */
describe("public repository warning", () => {
  function engineWith(
    visibility: "public" | "private" | "unknown",
    accept: boolean,
    extra: Partial<SyncEngineDeps> = {}
  ) {
    const asked: string[] = [];
    const probed: string[] = [];
    const engine = newEngine({
      checkRepoVisibility: async (url) => {
        probed.push(url);
        return visibility;
      },
      confirmPublicRepo: async (url) => {
        asked.push(url);
        return accept;
      },
      ...extra,
    });
    return { engine, asked, probed };
  }

  it("holds the push until a public repo is acknowledged, and keeps the note pending", async () => {
    const { engine, asked } = engineWith("public", false);
    vault.put("a.md", "alpha");

    const outcome = await engine.runCycle("manual");

    expect(asked).toEqual([settings.repoUrl]);
    expect(outcome.pushed).toBe(false);
    expect(repo.pushes).toBe(0);
    // Held, not lost: the index must NOT record it as synced, or the note would stop
    // syncing the moment the user later accepted.
    expect(await index.hasChanged("a.md", bytes("alpha"))).toBe(true);
  });

  it("pushes once accepted, and records the acknowledgment for that URL", async () => {
    const { engine, asked } = engineWith("public", true);
    vault.put("a.md", "alpha");

    const outcome = await engine.runCycle("manual");

    expect(asked.length).toBe(1);
    expect(outcome.pushed).toBe(true);
    expect(await index.hasChanged("a.md", bytes("alpha"))).toBe(false);
  });

  it("never asks again once the URL is in the acknowledged list", async () => {
    settings = { ...settings, acknowledgedPublicRepos: [settings.repoUrl] };
    const { engine, asked, probed } = engineWith("public", false);
    vault.put("a.md", "alpha");

    const outcome = await engine.runCycle("manual");

    expect(asked).toEqual([]);
    expect(probed, "an acknowledged repo should not even be probed").toEqual([]);
    expect(outcome.pushed).toBe(true);
  });

  it("does not warn for a private repo, and probes only once per session", async () => {
    const { engine, asked, probed } = engineWith("private", false);
    vault.put("a.md", "alpha");
    await engine.runCycle("manual");
    vault.put("b.md", "beta");
    await engine.runCycle("manual");

    expect(asked).toEqual([]);
    expect(probed.length, "one API call per session, not per cycle").toBe(1);
    expect(repo.pushes).toBe(2);
  });

  it("FAILS OPEN when visibility cannot be determined", async () => {
    // The Contents-only token case. Sync must be completely unaffected.
    const { engine, asked } = engineWith("unknown", false);
    vault.put("a.md", "alpha");

    const outcome = await engine.runCycle("manual");

    expect(asked).toEqual([]);
    expect(outcome.pushed).toBe(true);
  });

  it("FAILS OPEN when the host is not wired for the check at all", async () => {
    // No deps supplied — headless runs, tests, and any future embedding.
    const engine = newEngine();
    vault.put("a.md", "alpha");

    expect((await engine.runCycle("manual")).pushed).toBe(true);
  });

  it("does not re-ask on background cycles after being declined, but does on a manual one", async () => {
    // Same rule as a locked vault: only user-initiated syncs may raise a dialog.
    const { engine, asked } = engineWith("public", false);
    vault.put("a.md", "alpha");

    await engine.runCycle("manual");
    expect(asked.length).toBe(1);

    await engine.runCycle("interval");
    await engine.runCycle("debounce");
    expect(asked.length, "a background cycle must not pop a dialog").toBe(1);

    await engine.runCycle("manual");
    expect(asked.length, "asking the user again is fine when the USER asked").toBe(2);
  });

  it("recovers the held work on the next cycle once accepted", async () => {
    let accept = false;
    const engine = newEngine({
      checkRepoVisibility: async () => "public",
      confirmPublicRepo: async () => accept,
    });
    vault.put("a.md", "alpha");

    await engine.runCycle("manual");
    expect(repo.pushes).toBe(0);

    accept = true;
    const outcome = await engine.runCycle("manual");

    expect(outcome.pushed).toBe(true);
    expect(decoder.decode(await decryptBytes(await repo.readBlob("a.md.gpg"), vaultKey))).toBe("alpha");
  });
});

/**
 * The status bar answers "is everything published?", not "did a cycle run?".
 *
 * Found on Android 2026-08-08: declining the public-repo warning left the bar reading
 * "Obsync: synced just now" while the note was deliberately withheld. The index was
 * correct — nothing was recorded as synced, and the next cycle retried — so this was a
 * reporting bug only. The cause was that `hasPendingWork` consulted `dirty`, which
 * every cycle clears whether or not anything reached the remote, so work could be
 * unpublished without being dirty.
 *
 * Same principle as the G3 locked-status fix, one path further along.
 */
describe("status bar truthfulness after a held push", () => {
  function heldEngine(accept: () => boolean) {
    return newEngine({
      checkRepoVisibility: async () => "public",
      confirmPublicRepo: async () => accept(),
    });
  }

  it("reports pending, not synced, when the public-repo warning withheld the push", async () => {
    const engine = heldEngine(() => false);
    vault.put("a.md", "alpha");

    await engine.requestSync("manual");

    expect(repo.pushes, "the push really was held").toBe(0);
    expect(
      engine.hasPendingWork(),
      "the note is unpublished, so the bar must read 'changes pending'"
    ).toBe(true);
  });

  it("stops reporting pending once the held work is accepted and lands", async () => {
    let accept = false;
    const engine = heldEngine(() => accept);
    vault.put("a.md", "alpha");
    await engine.requestSync("manual");
    expect(engine.hasPendingWork()).toBe(true);

    accept = true;
    await engine.requestSync("manual");

    expect(repo.pushes).toBe(1);
    expect(engine.hasPendingWork(), "everything is published now").toBe(false);
  });

  it("clears the pending claim when the withheld edit is simply reverted", async () => {
    // Recomputed per cycle rather than accumulated: work that stops existing is not
    // pending, and a stale counter would pin the bar to "changes pending" for good.
    const engine = heldEngine(() => false);
    vault.put("a.md", "alpha");
    await engine.requestSync("manual");
    expect(engine.hasPendingWork()).toBe(true);

    vault.files.delete("a.md");
    await engine.requestSync("manual");

    expect(engine.hasPendingWork()).toBe(false);
  });

  it("carries the same truth into the locked status the ribbon and bar derive", async () => {
    const engine = heldEngine(() => false);
    vault.put("a.md", "alpha");
    await engine.requestSync("manual");

    engine.lock();

    // One predicate feeds all three consumers: the synced case, the idle case, and
    // `pending` here. They cannot disagree.
    expect(engine.currentStatus()).toMatchObject({ kind: "locked", pending: true });
  });

  it("does not start a background push for work it cannot publish", async () => {
    // Held work is pending but not PUBLISHABLE: the warning re-asks only on a
    // user-initiated sync, so a hide-triggered cycle would re-encrypt the whole
    // changed set and hold it again — cost at exactly the moment the WebView freezes.
    const engine = heldEngine(() => false);
    vault.put("a.md", "alpha");
    await engine.requestSync("manual");
    expect(engine.hasPendingWork()).toBe(true);

    const spy = vi.spyOn(engine, "requestSync");
    engine.onAppHide();

    expect(spy, "pending must not drag a doomed push into the freeze window").not.toHaveBeenCalled();
  });
});

describe("a cycle that commits nothing must not claim the notes are synced", () => {
  /**
   * The safety net for a missed stage, whatever its cause.
   *
   * Observed live on 2026-08-07: staging silently skipped a note (isomorphic-git's
   * compareStats is blind to a same-second, same-size rewrite — see git.ts), yet the
   * cycle went on to mark it synced. That single wrong claim is what turned a
   * recoverable miss into permanent loss: later cycles saw the note as unchanged and
   * never retried, and when the remote next touched it the merge read base == local,
   * chose remote-wins, and overwrote the only surviving copy — no conflict file, no
   * trash, no notice.
   *
   * So the index must record a note as synced only once a commit has actually captured
   * it. Then a miss costs a redundant re-encrypt next cycle instead of the note.
   */
  it("retries the edit on the next cycle instead of forgetting it", async () => {
    vault.put("a.md", "alpha");
    const engine = newEngine();

    // Stand in for any reason a commit fails to materialise.
    const commitAll = vi.spyOn(repo, "commitAll").mockResolvedValueOnce(null);
    await engine.runCycle("manual");
    commitAll.mockRestore();

    expect(await repo.headOid(), "nothing should have been committed").toBeNull();

    await engine.runCycle("manual");

    const head = await repo.headOid();
    expect(head, "the next cycle must retry, not skip the note as already synced").not.toBeNull();
    expect(await repo.listTrackedFiles(head!)).toContain("a.md.gpg");
  }, 30_000);

  it("still clears an idle cycle without complaint", async () => {
    // The guard keys off "a commit happened", so the ordinary no-work cycle — which
    // also commits nothing — must stay silent rather than look like a failure.
    const engine = newEngine();
    vault.put("a.md", "alpha");
    await engine.runCycle("manual");

    const before = await repo.headOid();
    await engine.runCycle("manual");

    expect(await repo.headOid()).toBe(before);
  }, 30_000);
});

/**
 * Attachments. Vaults contain images, PDFs and audio, and the pipeline was designed and
 * tested around markdown. Audited 2026-08-07: every layer was already byte-safe EXCEPT
 * the both-sides-changed merge, which decoded to UTF-8, ran diff3, and re-encoded —
 * proven to rewrite a PNG into bytes matching neither side. These pin the whole path.
 */
describe("binary attachments", () => {
  function putBytes(path: string, data: Uint8Array) {
    vault.files.set(path, data);
  }
  function getBytes(path: string): Uint8Array | undefined {
    return vault.files.get(path);
  }

  it("round-trips an image through a full cycle byte-identically", async () => {
    putBytes("Attachments/pic.png", PNG_1X1);

    await newEngine().runCycle("manual");

    const blob = await repo.readBlob("Attachments/pic.png.gpg");
    const decrypted = await decryptBytes(blob, vaultKey);
    expect(sameBytes(decrypted, PNG_1X1)).toBe(true);
  });

  it("syncs notes and attachments together in one cycle", async () => {
    vault.put("Notes/Ideas.md", "# Ideas\n\ncafé ☕\n");
    putBytes("Attachments/pic.png", PNG_1X1);
    putBytes("Attachments/odd.bin", WITH_NULS);
    putBytes("Attachments/clip.mp3", VALID_UTF8_BINARY);

    const outcome = await newEngine().runCycle("manual");

    expect(outcome.changed).toBe(4);
    for (const [path, expected] of [
      ["Notes/Ideas.md", new TextEncoder().encode("# Ideas\n\ncafé ☕\n")],
      ["Attachments/pic.png", PNG_1X1],
      ["Attachments/odd.bin", WITH_NULS],
      ["Attachments/clip.mp3", VALID_UTF8_BINARY],
    ] as const) {
      const back = await decryptBytes(await repo.readBlob(`${path}.gpg`), vaultKey);
      expect(sameBytes(back, expected), `${path} must round-trip`).toBe(true);
    }
  });

  it("brings an image down from another device byte-identically", async () => {
    vault.put("a.md", "alpha");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;

    // Another device added a PNG.
    await repo.writeWorkingFile("Attachments/remote.png.gpg", await encryptBytes(PNG_1X1, vaultKey));
    repo.remote = (await repo.commitAll("remote adds an image"))!;
    await repo.resetTo(base);

    await newEngine().runCycle("manual");

    expect(sameBytes(getBytes("Attachments/remote.png")!, PNG_1X1)).toBe(true);
  });

  it("NEVER text-merges an image changed on both sides — both copies stay intact", async () => {
    // diff3 would report a CLEAN merge on this shape, because the 0x0A bytes look like
    // line breaks. That is exactly how the original bug corrupted files silently.
    const baseImage = mergeableBinary(0x10, 0x20);
    const localImage = mergeableBinary(0x11, 0x20);
    const remoteImage = mergeableBinary(0x10, 0x21);

    putBytes("Attachments/pic.png", baseImage);
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;

    // Author the remote commit as the other device, so the label can be checked.
    settings = { ...settings, deviceName: "phone" };
    await repo.writeWorkingFile("Attachments/pic.png.gpg", await encryptBytes(remoteImage, vaultKey));
    repo.remote = (await repo.commitAll("remote edits the image"))!;
    await repo.resetTo(base);
    settings = { ...settings, deviceName: "laptop" };

    putBytes("Attachments/pic.png", localImage);
    const outcome = await newEngine().runCycle("manual");

    expect(outcome.conflicts).toEqual(["Attachments/pic.png"]);

    // Local copy untouched, byte for byte.
    expect(sameBytes(getBytes("Attachments/pic.png")!, localImage)).toBe(true);

    // Remote copy parked alongside, byte for byte, named after the OTHER device.
    const conflictPath = [...vault.files.keys()].find((p) => p.includes("conflict from"));
    expect(conflictPath).toBeDefined();
    expect(conflictPath).toContain("conflict from phone");
    expect(conflictPath!.endsWith(".png")).toBe(true);
    expect(sameBytes(getBytes(conflictPath!)!, remoteImage)).toBe(true);

    // And nothing anywhere is the UTF-8 mangling the old path produced.
    for (const bytes of vault.files.values()) {
      expect(toHex(bytes).includes("efbfbd")).toBe(false);
    }
  });

  it("still merges ordinary notes — the guard must not disable text merging", async () => {
    vault.put("note.md", "line one\nline two\nline three\n");
    await newEngine().runCycle("manual");
    const base = (await repo.headOid())!;
    repo.remote = await makeRemoteCommit(
      { "note.md": "line one CHANGED\nline two\nline three\n" },
      base
    );
    vault.put("note.md", "line one\nline two\nline three CHANGED\n");

    const outcome = await newEngine().runCycle("manual");

    expect(outcome.conflicts).toEqual([]);
    expect(vault.text("note.md")).toBe("line one CHANGED\nline two\nline three CHANGED\n");
  });

  it("propagates an attachment deletion like any other file", async () => {
    putBytes("Attachments/pic.png", PNG_1X1);
    vault.put("a.md", "alpha");
    await newEngine().runCycle("manual");

    vault.files.delete("Attachments/pic.png");
    const outcome = await newEngine().runCycle("manual");

    expect(outcome.deleted).toBe(1);
    expect(await repo.readBlobIfPresent("Attachments/pic.png.gpg")).toBeNull();
  });
});

/**
 * The password-safety operations. Four distinct things share a name in most people's
 * heads; the tests exist to keep them distinct in the code too.
 */
describe("change passphrase", () => {
  it("re-wraps without touching a single note blob", async () => {
    vault.put("a.md", "alpha");
    vault.put("b.md", "beta");
    const session = new PassphraseSession({} as never);
    session.configure(repo.vaultKeyStore(), { ask: async () => PASSPHRASE });
    const engine = newEngine({ session });
    await engine.runCycle("manual");

    const before = new Map<string, string>();
    for (const path of await repo.listTrackedFiles()) {
      before.set(path, toHex(await repo.readBlob(path)));
    }

    await engine.changePassphrase("an entirely different passphrase");

    // O(1) means exactly this: every note blob byte-identical afterwards.
    for (const [path, hex] of before) {
      if (path === ".vault-key.gpg") continue;
      expect(toHex(await repo.readBlob(path)), `${path} must not be re-encrypted`).toBe(hex);
    }
    // Only the key blob changed.
    expect(toHex(await repo.readBlob(".vault-key.gpg"))).not.toBe(before.get(".vault-key.gpg"));
  }, 90_000);

  it("refuses while the vault is locked", async () => {
    vault.put("a.md", "alpha");
    const engine = newEngine();
    engine.lock();
    await expect(engine.changePassphrase("some new passphrase here")).rejects.toThrow(/[Uu]nlock/);
  });
});

describe("reset encryption", () => {
  /** A session backed by the real key store, so key blobs actually move. */
  function realEngine(passphrase = PASSPHRASE, overrides: Partial<SyncEngineDeps> = {}) {
    const session = new PassphraseSession({} as never);
    session.configure(repo.vaultKeyStore(), { ask: async () => passphrase });
    return newEngine({ session, ...overrides });
  }

  it("re-encrypts under a new key and leaves exactly one root commit", async () => {
    vault.put("a.md", "alpha");
    vault.put("b.md", "beta");
    const engine = realEngine();
    await engine.runCycle("manual");
    const beforeHead = (await repo.headOid())!;

    const { commit, reEncrypted } = await engine.resetEncryption("a completely new passphrase");

    expect(reEncrypted).toBe(2);
    expect(await repo.headOid()).toBe(commit);
    // A root commit: no ancestry with what it replaced.
    expect(await repo.findMergeBase(beforeHead, commit)).toBeNull();
    expect((await repo.listTrackedFiles(commit)).sort()).toEqual(
      [".vault-key.gpg", "a.md.gpg", "b.md.gpg"].sort()
    );
  }, 90_000);

  it("makes the OLD passphrase and OLD recovery key stop working", async () => {
    vault.put("a.md", "alpha");
    const engine = realEngine();
    await engine.runCycle("manual");
    const oldKeyBlob = (await repo.readBlobIfPresent(".vault-key.gpg"))!;

    await engine.resetEncryption("the replacement passphrase");

    const newKeyBlob = (await repo.readBlobIfPresent(".vault-key.gpg"))!;
    expect(toHex(newKeyBlob)).not.toBe(toHex(oldKeyBlob));
    // The old passphrase cannot open the new blob.
    await expect(unwrapMasterKey(newKeyBlob, PASSPHRASE)).rejects.toThrow();
    // And the new one can.
    await expect(unwrapMasterKey(newKeyBlob, "the replacement passphrase")).resolves.toBeTruthy();
  }, 90_000);

  it("content stays readable under the new key", async () => {
    vault.put("a.md", "alpha content");
    const engine = realEngine();
    await engine.runCycle("manual");

    await engine.resetEncryption("yet another good passphrase");

    const newKey = await unwrapMasterKey((await repo.readBlobIfPresent(".vault-key.gpg"))!, "yet another good passphrase");
    const blob = await repo.readBlob("a.md.gpg");
    expect(decoder.decode(await decryptBytes(blob, newKey))).toBe("alpha content");
  }, 90_000);

  it("drops remote-only ciphertext it cannot read, which is the security model", async () => {
    vault.put("a.md", "alpha");
    const engine = realEngine();
    await engine.runCycle("manual");
    // A blob no local file corresponds to — as if another device had pushed it.
    await repo.writeWorkingFile("ghost.md.gpg", await encryptBytes(bytes("unreadable"), vaultKey));
    await repo.commitAll("another device pushed something");

    const { commit } = await engine.resetEncryption("the new passphrase please");

    // Deliberately gone: nothing on this device can decrypt it, so it cannot be carried
    // forward under a new key. Documented, not accidental.
    expect(await repo.listTrackedFiles(commit)).not.toContain("ghost.md.gpg");
  }, 90_000);

  it("device B converges after device A resets, and B's unsynced edit survives", async () => {
    // Harness caveat, stated because it changes what this proves: both "devices" share
    // one MemoryVault and one object store. So B's local-only file is added AFTER A's
    // reset — if it were added before, A would simply have re-encrypted it and the test
    // would pass without exercising recovery at all.
    vault.put("shared.md", "shared v1");
    const deviceA = realEngine();
    await deviceA.runCycle("manual");
    const preResetHead = (await repo.headOid())!;

    const reset = await deviceA.resetEncryption("device A picks a new passphrase");
    expect(await repo.listTrackedFiles(reset.commit)).not.toContain("only-on-b.md.gpg");

    // Now B: sitting on the OLD history, holding a note A has never seen.
    repo.remote = reset.commit;
    await repo.resetTo(preResetHead);
    vault.put("only-on-b.md", "B wrote this and never pushed it");

    const sessionB = new PassphraseSession({} as never);
    sessionB.configure(repo.vaultKeyStore(), { ask: async () => "device A picks a new passphrase" });
    const log = new DebugLog(() => true, () => [], () => {});
    const engineB = newEngine({ session: sessionB, log });
    const outcome = await engineB.runCycle("manual");

    // It really did take the rewritten-remote path, not an ordinary merge.
    expect(log.contents()).toContain("remote.rewritten");

    // B's own note survived and is now stored under the NEW key.
    expect(vault.text("only-on-b.md")).toBe("B wrote this and never pushed it");
    const newKey = await unwrapMasterKey(
      (await repo.readBlobIfPresent(".vault-key.gpg"))!,
      "device A picks a new passphrase"
    );
    expect(decoder.decode(await decryptBytes(await repo.readBlob("only-on-b.md.gpg"), newKey))).toBe(
      "B wrote this and never pushed it"
    );
    // A's content is intact on B, and nothing conflicted.
    expect(vault.text("shared.md")).toBe("shared v1");
    expect(outcome.conflicts).toEqual([]);
  }, 120_000);
});
