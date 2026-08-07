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
import { PNG_1X1, VALID_UTF8_BINARY, WITH_NULS, sameBytes, toHex } from "./binaryFixtures";
import { formatRecoveryKey, parseRecoveryKey } from "../src/recoveryKey";
import type { CiphertextProbe } from "../src/crypto";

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

    expect(calls).toEqual([{ create: true, retry: false, badRecoveryKey: false }]);
    expect(unlocked.data.byteLength).toBe(MASTER_KEY_BYTES);
    // The published blob must unwrap to exactly the key we're now using.
    expect((await unwrapMasterKey(current()!, PASSPHRASE)).data).toEqual(unlocked.data);
  }, 30_000);

  /**
   * Creation is the one moment a recovery key is free to save and matters most: until
   * it exists the passphrase is the ONLY way in, and a user who never opens settings
   * has no recovery path at all. The security rules always specified the export as
   * offered "at creation, and retroactively"; only the retroactive half was built,
   * which the fresh-install README validation caught (2026-08-08).
   *
   * The flag is consume-once so that declining is final for the session rather than
   * nagging on every later sync. `main.ts` reads it from the single `onStatus` hook.
   */
  it("reports that the vault key was just minted, so creation can offer the export", async () => {
    const { store } = fakeStore(null);
    const { prompt } = fakePrompt([PASSPHRASE]);
    const session = newSession(store, prompt);

    await session.ensureUnlocked();

    expect(session.justMintedVaultKey()).toBe(true);
  }, 30_000);

  it("reports it only ONCE, so declining the offer does not re-prompt", async () => {
    const { store } = fakeStore(null);
    const { prompt } = fakePrompt([PASSPHRASE]);
    const session = newSession(store, prompt);
    await session.ensureUnlocked();

    expect(session.justMintedVaultKey()).toBe(true);
    expect(session.justMintedVaultKey(), "a second status change must not re-offer").toBe(false);
    expect(session.justMintedVaultKey()).toBe(false);
  }, 30_000);

  it("does NOT report it when opening a vault that already has a key", async () => {
    // Otherwise every device joining an existing vault would be offered a "new" key.
    const { store } = fakeStore(wrapped);
    const { prompt } = fakePrompt([PASSPHRASE]);
    const session = newSession(store, prompt);

    await session.ensureUnlocked();

    expect(session.justMintedVaultKey()).toBe(false);
  }, 30_000);

  it("still exposes the key afterwards, so the settings action keeps working", async () => {
    // Declining the offer must cost the user nothing permanent: Settings -> Recovery
    // key derives the same string from the in-memory key, on demand, forever.
    const { store } = fakeStore(null);
    const { prompt } = fakePrompt([PASSPHRASE]);
    const session = newSession(store, prompt);
    const minted = await session.ensureUnlocked();

    session.justMintedVaultKey(); // "Not now"

    const formatted = await formatRecoveryKey(session.get().data);
    const parsed = await parseRecoveryKey(formatted);
    expect(parsed.kind).toBe("ok");
    if (parsed.kind === "ok") expect(parsed.key).toEqual(minted.data);
  }, 30_000);

  it("unwraps the existing key without republishing it", async () => {
    const { store } = fakeStore(wrapped);
    const { prompt, calls } = fakePrompt([PASSPHRASE]);

    const unlocked = await newSession(store, prompt).ensureUnlocked();

    expect(unlocked.data).toEqual(key.data);
    expect(calls).toEqual([{ create: false, retry: false, badRecoveryKey: false }]);
    expect(store.write).not.toHaveBeenCalled();
  }, 30_000);

  it("re-prompts after a wrong passphrase", async () => {
    const { store } = fakeStore(wrapped);
    const { prompt, calls } = fakePrompt([WRONG, PASSPHRASE]);

    expect((await newSession(store, prompt).ensureUnlocked()).data).toEqual(key.data);
    expect(calls).toEqual([
      { create: false, retry: false, badRecoveryKey: false },
      { create: false, retry: true, badRecoveryKey: false },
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

/**
 * Binary payloads. `format: "binary"` should already be byte-safe, but "should be" is
 * not evidence — vaults contain images and PDFs, and a silent UTF-8 round trip would be
 * invisible until someone opened a corrupted photo.
 */
describe("binary payloads", () => {
  it("round-trips real binary byte-identically", async () => {
    const key = generateMasterKey();
    for (const [name, data] of [
      ["png", PNG_1X1],
      ["nul bytes", WITH_NULS],
      ["valid utf-8 but not text", VALID_UTF8_BINARY],
    ] as const) {
      const back = await decryptBytes(await encryptBytes(data, key), key);
      expect(sameBytes(back, data), `${name} must survive unchanged`).toBe(true);
      expect(back.length, `${name} length`).toBe(data.length);
    }
  });

  it("keeps ciphertext free of the plaintext bytes", async () => {
    const key = generateMasterKey();
    const cipher = await encryptBytes(PNG_1X1, key);
    // The PNG signature must not appear verbatim in the encrypted output.
    expect(toHex(cipher).includes(toHex(PNG_1X1.subarray(0, 8)))).toBe(false);
  });

  it("round-trips a 1 MB payload without truncation", async () => {
    const key = generateMasterKey();
    const big = new Uint8Array(1024 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 0xff;
    const back = await decryptBytes(await encryptBytes(big, key), key);
    expect(back.length).toBe(big.length);
    expect(sameBytes(back, big)).toBe(true);
  });
});

/**
 * Recovery key unlock and passphrase change.
 *
 * A recovery key IS the vault key, so it bypasses the wrapped blob entirely — which is
 * exactly what makes it work when the passphrase is lost, and exactly why it has to be
 * validated against real ciphertext rather than against the blob.
 */
describe("recovery key unlock", () => {
  /** A probe that decrypts only under the true key, as the shadow repo would. */
  function probeFor(vaultKey: VaultKey) {
    return {
      read: async () => encryptBytes(new TextEncoder().encode("a synced note"), vaultKey),
    };
  }

  function sessionWith(store: VaultKeyStore, prompt: PassphrasePrompt, probe?: CiphertextProbe) {
    const session = new PassphraseSession({} as never);
    session.configure(store, prompt, probe);
    return session;
  }

  it("unlocks with a correct recovery key instead of the passphrase", async () => {
    const { store } = fakeStore(wrapped);
    const recovery = await formatRecoveryKey(key.data);
    const { prompt } = fakePrompt([recovery]);

    const session = sessionWith(store, prompt, probeFor(key));
    const unlocked = await session.ensureUnlocked();

    expect(unlocked.data).toEqual(key.data);
    expect(session.wasOpenedWithRecoveryKey()).toBe(true);
    // The wrapped blob is untouched: the passphrase still works too.
    expect(store.write).not.toHaveBeenCalled();
  }, 30_000);

  it("rejects a recovery key for a DIFFERENT vault by decrypting real ciphertext", async () => {
    const { store } = fakeStore(wrapped);
    const stranger = generateMasterKey();
    const { prompt, calls } = fakePrompt([await formatRecoveryKey(stranger.data), PASSPHRASE]);

    const session = sessionWith(store, prompt, probeFor(key));
    expect((await session.ensureUnlocked()).data).toEqual(key.data);

    // Re-prompted as a mismatch, NOT as a typo — the checksum was fine.
    expect(calls[1]).toMatchObject({ retry: true, badRecoveryKey: false });
    expect(session.wasOpenedWithRecoveryKey()).toBe(false);
  }, 30_000);

  it("reports a mistyped recovery key as a typo, not a wrong key", async () => {
    const { store } = fakeStore(wrapped);
    const good = await formatRecoveryKey(key.data);
    const chars = [...good];
    const at = good.length - 8;
    chars[at] = chars[at] === "7" ? "9" : "7";
    const { prompt, calls } = fakePrompt([chars.join(""), PASSPHRASE]);

    await sessionWith(store, prompt, probeFor(key)).ensureUnlocked();

    expect(calls[1]).toMatchObject({ badRecoveryKey: true });
  }, 30_000);

  it("accepts a recovery key unvalidated when the vault has no ciphertext yet", async () => {
    // Documented behaviour: nothing to test against, so accept and fail later rather
    // than refuse a correct key because the first sync has not happened.
    const { store } = fakeStore(wrapped);
    const { prompt } = fakePrompt([await formatRecoveryKey(key.data)]);

    const session = sessionWith(store, prompt, { read: async () => null });
    expect((await session.ensureUnlocked()).data).toEqual(key.data);
  }, 30_000);

  it("still treats an ordinary passphrase as a passphrase", async () => {
    const { store } = fakeStore(wrapped);
    const { prompt } = fakePrompt([PASSPHRASE]);
    const session = sessionWith(store, prompt, probeFor(key));
    expect((await session.ensureUnlocked()).data).toEqual(key.data);
    expect(session.wasOpenedWithRecoveryKey()).toBe(false);
  }, 30_000);
});

describe("changePassphrase", () => {
  it("re-wraps the SAME key, so no note needs re-encrypting", async () => {
    const { store, current } = fakeStore(wrapped);
    const { prompt } = fakePrompt([PASSPHRASE]);
    const session = new PassphraseSession({} as never);
    session.configure(store, prompt);
    const before = await session.ensureUnlocked();

    await session.changePassphrase("a brand new set of words here");

    // Same key, new wrapper: the whole point of O(1).
    expect(session.get().data).toEqual(before.data);
    expect((await unwrapMasterKey(current()!, "a brand new set of words here")).data).toEqual(before.data);
    // And the old passphrase no longer opens it.
    await expect(unwrapMasterKey(current()!, PASSPHRASE)).rejects.toThrow();
  }, 60_000);

  it("turns a recovery-key session into a passphrase session", async () => {
    const { store } = fakeStore(wrapped);
    const { prompt } = fakePrompt([await formatRecoveryKey(key.data)]);
    const session = new PassphraseSession({} as never);
    session.configure(store, prompt, { read: async () => encryptBytes(new Uint8Array([1]), key) });
    await session.ensureUnlocked();
    expect(session.wasOpenedWithRecoveryKey()).toBe(true);

    await session.changePassphrase("another perfectly good passphrase");

    // The forgot-my-passphrase recovery is now complete.
    expect(session.wasOpenedWithRecoveryKey()).toBe(false);
  }, 60_000);

  it("refuses while locked", async () => {
    const { store } = fakeStore(wrapped);
    const { prompt } = fakePrompt([]);
    const session = new PassphraseSession({} as never);
    session.configure(store, prompt);
    await expect(session.changePassphrase("whatever words go here")).rejects.toThrow(/locked/);
  });
});
