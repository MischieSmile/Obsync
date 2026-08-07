import { describe, expect, it, vi } from "vitest";
import {
  CHECK_PLAINTEXT,
  CorruptedVaultError,
  PassphraseCancelledError,
  PassphraseSession,
  WrongPassphraseError,
  createCheckBlob,
  decryptBytes,
  decryptText,
  encryptBytes,
  encryptText,
  verifyCheckBlob,
  type CheckBlobStore,
  type PassphrasePrompt,
} from "../src/crypto";

const PASSPHRASE = "correct horse battery staple zebra";
const WRONG = "incorrect horse battery staple zebra";

describe("encrypt/decrypt round-trips", () => {
  it("round-trips UTF-8 note text", async () => {
    const note = "# Ideas\n\nDrink more café ☕\n\n- [ ] ship it\n";
    expect(await decryptText(await encryptText(note, PASSPHRASE), PASSPHRASE)).toBe(note);
  });

  it("round-trips arbitrary binary, including NULs and invalid UTF-8", async () => {
    const bytes = new Uint8Array([0x00, 0xff, 0xc3, 0x28, 0x00, 0x80, 0x0a]);
    expect(await decryptBytes(await encryptBytes(bytes, PASSPHRASE), PASSPHRASE)).toEqual(bytes);
  });

  it("round-trips an empty file", async () => {
    const empty = new Uint8Array(0);
    expect(await decryptBytes(await encryptBytes(empty, PASSPHRASE), PASSPHRASE)).toEqual(empty);
  });

  it("produces different ciphertext for identical plaintext", async () => {
    // This is why the plaintext hash index exists: re-encrypting an unchanged note
    // yields different bytes, so git would see every file as modified every cycle.
    const note = "same content";
    const a = await encryptText(note, PASSPHRASE);
    const b = await encryptText(note, PASSPHRASE);
    expect(a).not.toEqual(b);
    expect(await decryptText(a, PASSPHRASE)).toBe(await decryptText(b, PASSPHRASE));
  });

  it("does not leak plaintext into the ciphertext", async () => {
    const secret = "SUPERSECRETMARKER";
    const encrypted = await encryptText(`note containing ${secret}`, PASSPHRASE);
    expect(new TextDecoder().decode(encrypted)).not.toContain(secret);
  });
});

describe("failure modes", () => {
  it("throws WrongPassphraseError for the wrong passphrase", async () => {
    const encrypted = await encryptText("hello", PASSPHRASE);
    await expect(decryptText(encrypted, WRONG)).rejects.toBeInstanceOf(WrongPassphraseError);
  });

  it("throws CorruptedVaultError for bytes that aren't an OpenPGP message", async () => {
    const garbage = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    await expect(decryptBytes(garbage, PASSPHRASE)).rejects.toBeInstanceOf(CorruptedVaultError);
  });

  it("never returns partial output when decryption fails", async () => {
    const encrypted = await encryptText("a".repeat(5000), PASSPHRASE);
    // Corrupt the tail so integrity checking fails late rather than early.
    const tampered = new Uint8Array(encrypted);
    tampered[tampered.length - 5] ^= 0xff;
    await expect(decryptBytes(tampered, PASSPHRASE)).rejects.toThrow();
  });
});

describe("check blob", () => {
  it("verifies against the passphrase that created it", async () => {
    const blob = await createCheckBlob(PASSPHRASE);
    await expect(verifyCheckBlob(blob, PASSPHRASE)).resolves.toBeUndefined();
    expect(await decryptText(blob, PASSPHRASE)).toBe(CHECK_PLAINTEXT);
  });

  it("rejects a different passphrase as wrong, not corrupt", async () => {
    const blob = await createCheckBlob(PASSPHRASE);
    await expect(verifyCheckBlob(blob, WRONG)).rejects.toBeInstanceOf(WrongPassphraseError);
  });

  it("reports a decryptable blob with unexpected contents as corrupt", async () => {
    // Right passphrase, wrong payload: the repo isn't ours. Re-prompting can't help.
    const foreign = await encryptText("some other vault's marker", PASSPHRASE);
    await expect(verifyCheckBlob(foreign, PASSPHRASE)).rejects.toBeInstanceOf(CorruptedVaultError);
  });
});

function fakeStore(initial: Uint8Array | null = null) {
  let blob = initial;
  const store: CheckBlobStore = {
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

describe("PassphraseSession", () => {
  const plugin = {} as never;

  it("creates and publishes the check blob on first-ever sync", async () => {
    const { store, current } = fakeStore(null);
    const { prompt, calls } = fakePrompt([PASSPHRASE]);
    const session = new PassphraseSession(plugin);
    session.configure(store, prompt);

    expect(await session.ensureUnlocked()).toBe(PASSPHRASE);
    expect(calls).toEqual([{ create: true, retry: false }]);
    await verifyCheckBlob(current()!, PASSPHRASE);
  });

  it("verifies against an existing check blob without rewriting it", async () => {
    const blob = await createCheckBlob(PASSPHRASE);
    const { store } = fakeStore(blob);
    const { prompt, calls } = fakePrompt([PASSPHRASE]);
    const session = new PassphraseSession(plugin);
    session.configure(store, prompt);

    expect(await session.ensureUnlocked()).toBe(PASSPHRASE);
    expect(calls).toEqual([{ create: false, retry: false }]);
    expect(store.write).not.toHaveBeenCalled();
  });

  it("re-prompts after a wrong passphrase", async () => {
    const { store } = fakeStore(await createCheckBlob(PASSPHRASE));
    const { prompt, calls } = fakePrompt([WRONG, WRONG, PASSPHRASE]);
    const session = new PassphraseSession(plugin);
    session.configure(store, prompt);

    expect(await session.ensureUnlocked()).toBe(PASSPHRASE);
    expect(calls).toEqual([
      { create: false, retry: false },
      { create: false, retry: true },
      { create: false, retry: true },
    ]);
  });

  it("gives up on cancellation and stays locked", async () => {
    const { store } = fakeStore(await createCheckBlob(PASSPHRASE));
    const { prompt } = fakePrompt([null]);
    const session = new PassphraseSession(plugin);
    session.configure(store, prompt);

    await expect(session.ensureUnlocked()).rejects.toBeInstanceOf(PassphraseCancelledError);
    expect(session.isUnlocked()).toBe(false);
    expect(() => session.get()).toThrow("locked");
  });

  it("surfaces corruption instead of looping on it", async () => {
    const { store } = fakeStore(await encryptText("foreign marker", PASSPHRASE));
    const { prompt, calls } = fakePrompt([PASSPHRASE, PASSPHRASE, PASSPHRASE]);
    const session = new PassphraseSession(plugin);
    session.configure(store, prompt);

    await expect(session.ensureUnlocked()).rejects.toBeInstanceOf(CorruptedVaultError);
    expect(calls).toHaveLength(1);
  });

  it("coalesces concurrent unlock attempts into one prompt", async () => {
    const { store } = fakeStore(await createCheckBlob(PASSPHRASE));
    const { prompt, calls } = fakePrompt([PASSPHRASE]);
    const session = new PassphraseSession(plugin);
    session.configure(store, prompt);

    // Startup sync and the file watcher can both trigger; only one modal may open.
    const [a, b, c] = await Promise.all([
      session.ensureUnlocked(),
      session.ensureUnlocked(),
      session.ensureUnlocked(),
    ]);
    expect([a, b, c]).toEqual([PASSPHRASE, PASSPHRASE, PASSPHRASE]);
    expect(calls).toHaveLength(1);
  });

  it("re-prompts after lock()", async () => {
    const { store } = fakeStore(await createCheckBlob(PASSPHRASE));
    const { prompt, calls } = fakePrompt([PASSPHRASE, PASSPHRASE]);
    const session = new PassphraseSession(plugin);
    session.configure(store, prompt);

    await session.ensureUnlocked();
    session.lock();
    expect(session.isUnlocked()).toBe(false);
    await session.ensureUnlocked();
    expect(calls).toHaveLength(2);
  });
});
