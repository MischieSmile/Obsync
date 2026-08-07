import * as openpgp from "openpgp";
import type ObsyncPlugin from "./main";

/** The wrapped master key at repo root. Unwrapping it IS the passphrase check. */
export const VAULT_KEY_PATH = ".vault-key.gpg";

export const MASTER_KEY_BYTES = 32;
const SYMMETRIC_ALGORITHM = "aes256" as const;

/**
 * Argon2id parameters for wrapping the master key (RFC 9106's second recommended
 * profile, which is also OpenPGP.js's default). Cost is paid ONCE per unlock, not
 * per file, so this can be expensive without affecting sync throughput.
 *
 * Chosen with mobile in mind: 64 MiB is the peak either way, because OpenPGP.js
 * allocates a fixed ~65 MB WebAssembly.Memory for Argon2 regardless of this setting.
 * Dropping to 32 MiB would halve the work factor while leaving peak memory unchanged.
 * Measured at ~130 ms on desktop; expect roughly 0.4-0.7 s on phone hardware.
 */
export const ARGON2_PARAMS = { passes: 3, parallelism: 4, memoryExponent: 16 } as const;

const WRAP_CONFIG: openpgp.PartialConfig = {
  s2kType: openpgp.enums.s2k.argon2,
  s2kArgon2Params: { ...ARGON2_PARAMS },
};

/**
 * The passphrase failed to unwrap the master key: either genuinely wrong, or the key
 * blob belongs to a different vault. Callers re-prompt. NEVER let this reach a vault write.
 */
export class WrongPassphraseError extends Error {
  constructor(message = "Wrong passphrase") {
    super(message);
    this.name = "WrongPassphraseError";
  }
}

/**
 * Data that cannot be read at all: not a parseable OpenPGP message, a key blob of the
 * wrong size, or a note that the current master key does not open (for example one
 * left behind by a vault that was rekeyed). Re-prompting cannot help.
 */
export class CorruptedVaultError extends Error {
  constructor(message = "Data is corrupted or was encrypted with a different key") {
    super(message);
    this.name = "CorruptedVaultError";
  }
}

/** The symmetric key every note is encrypted with. Lives in memory only. */
export interface VaultKey {
  readonly data: Uint8Array;
}

function sessionKey(key: VaultKey) {
  return { data: key.data, algorithm: SYMMETRIC_ALGORITHM };
}

/** A fresh random master key. Generated once per vault (and again on rekey). */
export function generateMasterKey(): VaultKey {
  return { data: crypto.getRandomValues(new Uint8Array(MASTER_KEY_BYTES)) };
}

/**
 * Encrypt the master key under the passphrase. This is the ONLY place the passphrase
 * is used, and the only place the expensive KDF runs.
 */
export async function wrapMasterKey(key: VaultKey, passphrase: string): Promise<Uint8Array> {
  return (await openpgp.encrypt({
    message: await openpgp.createMessage({ binary: key.data }),
    passwords: [passphrase],
    format: "binary",
    config: WRAP_CONFIG,
  })) as Uint8Array;
}

/** Recover the master key. Throws WrongPassphraseError (re-promptable) or CorruptedVaultError. */
export async function unwrapMasterKey(blob: Uint8Array, passphrase: string): Promise<VaultKey> {
  let message;
  try {
    message = await openpgp.readMessage({ binaryMessage: blob });
  } catch (e) {
    throw new CorruptedVaultError(`Vault key blob is not a readable OpenPGP message: ${(e as Error).message}`);
  }

  let data: Uint8Array;
  try {
    const result = await openpgp.decrypt({ message, passwords: [passphrase], format: "binary" });
    data = result.data as Uint8Array;
  } catch (e) {
    // OpenPGP cannot distinguish a wrong password from a tampered blob; the
    // recoverable reading is the right default, and the length check below catches
    // a blob that decrypts but isn't a key.
    throw new WrongPassphraseError(`Could not unwrap the vault key: ${(e as Error).message}`);
  }

  if (data.byteLength !== MASTER_KEY_BYTES) {
    throw new CorruptedVaultError(`Vault key is ${data.byteLength} bytes, expected ${MASTER_KEY_BYTES}`);
  }
  return { data };
}

/**
 * Encrypt a note with the master key directly. No password packet is attached, so the
 * result cannot be opened by the passphrase alone — only by the unwrapped key. Output
 * is non-deterministic (fresh IV per message), which is why the plaintext hash index
 * exists.
 */
export async function encryptBytes(plaintext: Uint8Array, key: VaultKey): Promise<Uint8Array> {
  return (await openpgp.encrypt({
    message: await openpgp.createMessage({ binary: plaintext }),
    sessionKey: sessionKey(key),
    format: "binary",
  })) as Uint8Array;
}

/** Throws on corrupted data or a key mismatch. NEVER write partial output to the vault. */
export async function decryptBytes(ciphertext: Uint8Array, key: VaultKey): Promise<Uint8Array> {
  let message;
  try {
    message = await openpgp.readMessage({ binaryMessage: ciphertext });
  } catch (e) {
    throw new CorruptedVaultError(`Not a readable OpenPGP message: ${(e as Error).message}`);
  }
  try {
    const { data } = await openpgp.decrypt({ message, sessionKeys: sessionKey(key), format: "binary" });
    return data as Uint8Array;
  } catch (e) {
    throw new CorruptedVaultError(`Decryption failed: ${(e as Error).message}`);
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export async function encryptText(plaintext: string, key: VaultKey): Promise<Uint8Array> {
  return encryptBytes(encoder.encode(plaintext), key);
}

export async function decryptText(ciphertext: Uint8Array, key: VaultKey): Promise<string> {
  return decoder.decode(await decryptBytes(ciphertext, key));
}

/**
 * Where the wrapped master key lives. Backed by the shadow repo, but kept as an
 * interface so the session depends on neither git nor Obsidian.
 */
export interface VaultKeyStore {
  /** null when the repo has no key blob yet (first-ever sync). */
  read(): Promise<Uint8Array | null>;
  write(blob: Uint8Array): Promise<void>;
}

/** What the UI layer supplies; implemented by the passphrase modal in main.ts. */
export interface PassphrasePrompt {
  /** Resolves null if the user cancels. `create` asks for a new passphrase. */
  ask(options: { create: boolean; retry: boolean }): Promise<string | null>;
}

export class PassphraseCancelledError extends Error {
  constructor() {
    super("Passphrase entry cancelled");
    this.name = "PassphraseCancelledError";
  }
}

/**
 * Holds the unwrapped master key in memory ONLY. The passphrase is used to unwrap and
 * then dropped; neither is ever persisted or logged.
 *
 * ensureUnlocked(): if locked, open a modal; unwrap the key blob (create it on
 * first-ever sync). A failed unwrap IS the wrong-passphrase signal -> re-prompt.
 * Auto-lock (M4): if settings.autoLockMinutes > 0, wipe after idle; next sync re-prompts.
 */
export class PassphraseSession {
  private key: VaultKey | null = null;
  private store: VaultKeyStore | null = null;
  private prompt: PassphrasePrompt | null = null;
  private unlocking: Promise<VaultKey> | null = null;

  constructor(private plugin: ObsyncPlugin) {}

  /** Wired once the shadow repo and the UI layer exist. */
  configure(store: VaultKeyStore, prompt: PassphrasePrompt) {
    this.store = store;
    this.prompt = prompt;
  }

  isUnlocked(): boolean {
    return this.key !== null;
  }

  async ensureUnlocked(): Promise<VaultKey> {
    if (this.key) return this.key;
    // Concurrent triggers (startup + file watcher) must not stack modals.
    if (this.unlocking) return this.unlocking;
    this.unlocking = this.unlockLoop().finally(() => {
      this.unlocking = null;
    });
    return this.unlocking;
  }

  private async unlockLoop(): Promise<VaultKey> {
    const { store, prompt } = this;
    if (!store || !prompt) throw new Error("PassphraseSession.configure() was never called");

    const existing = await store.read();
    let retry = false;

    for (;;) {
      const entered = await prompt.ask({ create: existing === null, retry });
      if (entered === null) throw new PassphraseCancelledError();

      if (existing === null) {
        // First-ever sync: mint the master key this vault will use forever (until an
        // explicit rekey) and publish it wrapped under this passphrase.
        const key = generateMasterKey();
        await store.write(await wrapMasterKey(key, entered));
        this.key = key;
        return key;
      }

      try {
        this.key = await unwrapMasterKey(existing, entered);
        return this.key;
      } catch (e) {
        // Corruption is not recoverable by retyping — surface it instead of looping.
        if (e instanceof CorruptedVaultError) throw e;
        retry = true;
      }
    }
  }

  get(): VaultKey {
    if (!this.key) throw new Error("locked");
    return this.key;
  }

  lock() {
    // Zero the key material before dropping the reference.
    this.key?.data.fill(0);
    this.key = null;
  }
}
