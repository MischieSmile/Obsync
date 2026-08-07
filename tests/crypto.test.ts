import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  ARGON2_PARAMS,
  CorruptedVaultError,
  MASTER_KEY_BYTES,
  PassphraseCancelledError,
  PassphraseSession,
  WrongPassphraseError,
  decryptBytes,
  decryptText,
  encryptBytes,
  encryptText,
  generateMasterKey,
  unwrapMasterKey,
  wrapMasterKey,
  type PassphrasePrompt,
  type VaultKey,
  type VaultKeyStore,
} from "../src/crypto";
import * as openpgp from "openpgp";

const PASSPHRASE = "correct horse battery staple zebra";
const WRONG = "incorrect horse battery staple zebra";

const key = generateMasterKey();
const otherKey = generateMasterKey();
let wrapped: Uint8Array;

beforeAll(async () => {
  // Argon2 is deliberately expensive; wrap once and share across the suite.
  wrapped = await wrapMasterKey(key, PASSPHRASE);
}, 30_000);

describe("master key", () => {
  it("is 256 bits of fresh randomness", () => {
    expect(key.data.byteLength).toBe(MASTER_KEY_BYTES);
    expect(MASTER_KEY_BYTES).toBe(32);
    expect(generateMasterKey().data).not.toEqual(generateMasterKey().data);
  });

  it("uses the Argon2 profile recorded in CLAUDE.md", () => {
    // A guard against changing the KDF cost by accident: it is a format change that
    // makes every existing key blob unreadable by older builds.
    expect(ARGON2_PARAMS).toEqual({ passes: 3, parallelism: 4, memoryExponent: 16 });
  });

  it("round-trips through wrap/unwrap", async () => {
    expect((await unwrapMasterKey(wrapped, PASSPHRASE)).data).toEqual(key.data);
  });

  it("wraps to a small blob regardless of vault size", async () => {
    // The wrapped key is the only thing the passphrase ever touches.
    expect(wrapped.byteLength).toBeLessThan(512);
  });

  it("gives every device the same key from the same blob", async () => {
    const deviceA = await unwrapMasterKey(wrapped, PASSPHRASE);
    const deviceB = await unwrapMasterKey(wrapped, PASSPHRASE);
    expect(deviceA.data).toEqual(deviceB.data);
  });

  it("rejects the wrong passphrase as re-promptable", async () => {
    await expect(unwrapMasterKey(wrapped, WRONG)).rejects.toBeInstanceOf(WrongPassphraseError);
  });

  it("reports an unreadable blob as corruption, not a bad passphrase", async () => {
    const garbage = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    await expect(unwrapMasterKey(garbage, PASSPHRASE)).rejects.toBeInstanceOf(CorruptedVaultError);
  });

  it("rejects a blob that decrypts to something other than a key", async () => {
    // Right passphrase, wrong payload: this repo isn't ours. Retyping cannot help.
    const foreign = (await openpgp.encrypt({
      message: await openpgp.createMessage({ binary: new Uint8Array(8) }),
      passwords: [PASSPHRASE],
      format: "binary",
    })) as Uint8Array;
    await expect(unwrapMasterKey(foreign, PASSPHRASE)).rejects.toBeInstanceOf(CorruptedVaultError);
  });
});

describe("note encryption", () => {
  it("round-trips UTF-8 note text", async () => {
    const note = "# Ideas\n\nDrink more café ☕\n\n- [ ] ship it\n";
    expect(await decryptText(await encryptText(note, key), key)).toBe(note);
  });

  it("round-trips arbitrary binary and empty files", async () => {
    const raw = new Uint8Array([0x00, 0xff, 0xc3, 0x28, 0x00, 0x80, 0x0a]);
    expect(await decryptBytes(await encryptBytes(raw, key), key)).toEqual(raw);
    const empty = new Uint8Array(0);
    expect(await decryptBytes(await encryptBytes(empty, key), key)).toEqual(empty);
  });

  it("produces different ciphertext for identical plaintext", async () => {
    // Still non-deterministic (fresh IV per message), so the hash index is still the
    // only correct way to detect edits.
    const a = await encryptText("same content", key);
    const b = await encryptText("same content", key);
    expect(a).not.toEqual(b);
  });

  it("does not leak plaintext into the ciphertext", async () => {
    const encrypted = await encryptText("note containing SUPERSECRETMARKER", key);
    expect(new TextDecoder().decode(encrypted)).not.toContain("SUPERSECRETMARKER");
  });

  it("cannot be opened by the passphrase alone", async () => {
    // Notes carry no password packet, so possessing the passphrase without the
    // wrapped key blob is useless — this is what makes rekeying meaningful.
    const encrypted = await encryptText("secret", key);
    await expect(
      openpgp.decrypt({
        message: await openpgp.readMessage({ binaryMessage: encrypted }),
        passwords: [PASSPHRASE],
        format: "binary",
      })
    ).rejects.toThrow();
  });

  it("cannot be opened by a different master key", async () => {
    const encrypted = await encryptText("secret", key);
    await expect(decryptBytes(encrypted, otherKey)).rejects.toBeInstanceOf(CorruptedVaultError);
  });

  it("rejects tampered ciphertext rather than returning partial output", async () => {
    const encrypted = await encryptText("a".repeat(5000), key);
    const tampered = new Uint8Array(encrypted);
    tampered[tampered.length - 5] ^= 0xff;
    await expect(decryptBytes(tampered, key)).rejects.toThrow();
  });

  it("is fast enough to run per file", async () => {
    // The whole point of key wrapping: no KDF per note. This would take ~8s per 100
    // files under the old per-file S2K scheme.
    const note = new TextEncoder().encode("lorem ipsum ".repeat(100));
    const start = performance.now();
    for (let i = 0; i < 100; i++) await encryptBytes(note, key);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

function fakeStore(initial: Uint8Array | null = null) {
  let blob = initial;
  const store: VaultKeyStore = {
    read: vi.fn(async () => blob),
    write: vi.fn(async (next: Uint8Array) => {
      blob = next;
    }),
  };
  return { store, current: () => blob };
}

function fakePrompt(answers: (string | null)[]) {
  const calls: { create: boolean; retry: boolean }[] = [];
  const prompt: PassphrasePrompt = {
    ask: vi.fn(async (options) => {
      calls.push(options);
      return answers.shift() ?? null;
    }),
  };
  return { prompt, calls };
}

function newSession(store: VaultKeyStore, prompt: PassphrasePrompt) {
  const session = new PassphraseSession({} as never);
  session.configure(store, prompt);
  return session;
}

describe("PassphraseSession", () => {
  it("mints and publishes a wrapped key on first-ever sync", async () => {
    const { store, current } = fakeStore(null);
    const { prompt, calls } = fakePrompt([PASSPHRASE]);

    const unlocked = await newSession(store, prompt).ensureUnlocked();

    expect(calls).toEqual([{ create: true, retry: false }]);
    expect(unlocked.data.byteLength).toBe(MASTER_KEY_BYTES);
    // The published blob must unwrap to exactly the key we're now using.
    expect((await unwrapMasterKey(current()!, PASSPHRASE)).data).toEqual(unlocked.data);
  }, 30_000);

  it("unwraps the existing key without republishing it", async () => {
    const { store } = fakeStore(wrapped);
    const { prompt, calls } = fakePrompt([PASSPHRASE]);

    const unlocked = await newSession(store, prompt).ensureUnlocked();

    expect(unlocked.data).toEqual(key.data);
    expect(calls).toEqual([{ create: false, retry: false }]);
    expect(store.write).not.toHaveBeenCalled();
  }, 30_000);

  it("re-prompts after a wrong passphrase", async () => {
    const { store } = fakeStore(wrapped);
    const { prompt, calls } = fakePrompt([WRONG, PASSPHRASE]);

    expect((await newSession(store, prompt).ensureUnlocked()).data).toEqual(key.data);
    expect(calls).toEqual([
      { create: false, retry: false },
      { create: false, retry: true },
    ]);
  }, 30_000);

  it("gives up on cancellation and stays locked", async () => {
    const { store } = fakeStore(wrapped);
    const { prompt } = fakePrompt([null]);
    const session = newSession(store, prompt);

    await expect(session.ensureUnlocked()).rejects.toBeInstanceOf(PassphraseCancelledError);
    expect(session.isUnlocked()).toBe(false);
    expect(() => session.get()).toThrow("locked");
  });

  it("surfaces corruption instead of looping on it", async () => {
    const { store } = fakeStore(new Uint8Array([9, 9, 9, 9]));
    const { prompt, calls } = fakePrompt([PASSPHRASE, PASSPHRASE, PASSPHRASE]);

    await expect(newSession(store, prompt).ensureUnlocked()).rejects.toBeInstanceOf(CorruptedVaultError);
    expect(calls).toHaveLength(1);
  });

  it("coalesces concurrent unlock attempts into one prompt", async () => {
    const { store } = fakeStore(wrapped);
    const { prompt, calls } = fakePrompt([PASSPHRASE]);
    const session = newSession(store, prompt);

    const results = await Promise.all([
      session.ensureUnlocked(),
      session.ensureUnlocked(),
      session.ensureUnlocked(),
    ]);
    for (const result of results) expect(result.data).toEqual(key.data);
    expect(calls).toHaveLength(1);
  }, 30_000);

  it("zeroes the key material on lock and re-prompts afterwards", async () => {
    const { store } = fakeStore(wrapped);
    const { prompt, calls } = fakePrompt([PASSPHRASE, PASSPHRASE]);
    const session = newSession(store, prompt);

    const unlocked: VaultKey = await session.ensureUnlocked();
    session.lock();

    expect(session.isUnlocked()).toBe(false);
    expect(unlocked.data).toEqual(new Uint8Array(MASTER_KEY_BYTES));

    await session.ensureUnlocked();
    expect(calls).toHaveLength(2);
  }, 30_000);
});
