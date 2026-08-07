import * as openpgp from "openpgp";
import type ObsyncPlugin from "./main";

export const CHECK_BLOB_PATH = ".vault-check.gpg";
export const CHECK_PLAINTEXT = "obsync-check-v1";

/**
 * The passphrase was rejected: either genuinely wrong, or the blob was produced by a
 * different passphrase. Callers re-prompt. NEVER let this reach a vault write.
 */
export class WrongPassphraseError extends Error {
  constructor(message = "Wrong passphrase") {
    super(message);
    this.name = "WrongPassphraseError";
  }
}

/**
 * The passphrase decrypted the check blob, but the plaintext wasn't ours. The repo is
 * damaged or isn't an Obsync repo. Re-prompting would be pointless and destructive, so
 * this is deliberately distinct from WrongPassphraseError.
 */
export class CorruptedVaultError extends Error {
  constructor(message = "Vault check blob is corrupted or not an Obsync repo") {
    super(message);
    this.name = "CorruptedVaultError";
  }
}

/** Symmetric OpenPGP encryption. Binary format, max S2K iterations. */
export async function encryptBytes(plaintext: Uint8Array, passphrase: string): Promise<Uint8Array> {
  const message = await openpgp.createMessage({ binary: plaintext });
  return (await openpgp.encrypt({
    message,
    passwords: [passphrase],
    format: "binary",
    // 255 is the maximum iteration count exponent; the passphrase is the whole
    // security model, so make offline guessing as expensive as the format allows.
    config: { s2kIterationCountByte: 255 },
  })) as Uint8Array;
}

/** Throws on wrong passphrase or corrupted data. NEVER write partial output to the vault. */
export async function decryptBytes(ciphertext: Uint8Array, passphrase: string): Promise<Uint8Array> {
  let message;
  try {
    message = await openpgp.readMessage({ binaryMessage: ciphertext });
  } catch (e) {
    // Unparseable as OpenPGP at all — this isn't a passphrase problem.
    throw new CorruptedVaultError(`Not a readable OpenPGP message: ${(e as Error).message}`);
  }
  try {
    const { data } = await openpgp.decrypt({ message, passwords: [passphrase], format: "binary" });
    return data as Uint8Array;
  } catch (e) {
    // OpenPGP.js cannot tell "wrong password" from "tampered ciphertext": both surface
    // as a session-key or integrity failure. Treat as wrong passphrase, which is the
    // recoverable reading — the check blob is what actually disambiguates the two.
    throw new WrongPassphraseError(`Decryption failed: ${(e as Error).message}`);
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export async function encryptText(plaintext: string, passphrase: string): Promise<Uint8Array> {
  return encryptBytes(encoder.encode(plaintext), passphrase);
}

export async function decryptText(ciphertext: Uint8Array, passphrase: string): Promise<string> {
  return decoder.decode(await decryptBytes(ciphertext, passphrase));
}

/** The blob written to `.vault-check.gpg` on first push. */
export function createCheckBlob(passphrase: string): Promise<Uint8Array> {
  return encryptText(CHECK_PLAINTEXT, passphrase);
}

/**
 * Verify a passphrase against the check blob BEFORE anything touches the vault.
 * Throws WrongPassphraseError (re-promptable) or CorruptedVaultError (not).
 */
export async function verifyCheckBlob(blob: Uint8Array, passphrase: string): Promise<void> {
  const plaintext = await decryptText(blob, passphrase);
  if (plaintext !== CHECK_PLAINTEXT) throw new CorruptedVaultError();
}

/**
 * Where the check blob lives. Backed by the shadow repo, but kept as an interface so
 * the session doesn't depend on git and stays unit-testable.
 */
export interface CheckBlobStore {
  /** null when the repo has no check blob yet (first-ever sync). */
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
 * Holds the passphrase in memory ONLY. Never persisted, never logged.
 * ensureUnlocked(): if locked, open a modal; verify by decrypting the check blob
 * (create it on first-ever sync). Wrong passphrase -> re-prompt.
 * Auto-lock (M4): if settings.autoLockMinutes > 0, wipe after idle; next sync re-prompts.
 */
export class PassphraseSession {
  private passphrase: string | null = null;
  private store: CheckBlobStore | null = null;
  private prompt: PassphrasePrompt | null = null;
  private unlocking: Promise<string> | null = null;

  constructor(private plugin: ObsyncPlugin) {}

  /** Wired once the shadow repo and the UI layer exist. */
  configure(store: CheckBlobStore, prompt: PassphrasePrompt) {
    this.store = store;
    this.prompt = prompt;
  }

  isUnlocked(): boolean {
    return this.passphrase !== null;
  }

  async ensureUnlocked(): Promise<string> {
    if (this.passphrase) return this.passphrase;
    // Concurrent triggers (startup + file watcher) must not stack modals.
    if (this.unlocking) return this.unlocking;
    this.unlocking = this.unlockLoop().finally(() => {
      this.unlocking = null;
    });
    return this.unlocking;
  }

  private async unlockLoop(): Promise<string> {
    const { store, prompt } = this;
    if (!store || !prompt) throw new Error("PassphraseSession.configure() was never called");

    const existing = await store.read();
    let retry = false;

    for (;;) {
      const entered = await prompt.ask({ create: existing === null, retry });
      if (entered === null) throw new PassphraseCancelledError();

      if (existing === null) {
        // First-ever sync: this passphrase defines the vault. Nothing to verify against,
        // so publish the check blob other devices will verify against.
        await store.write(await createCheckBlob(entered));
        this.passphrase = entered;
        return entered;
      }

      try {
        await verifyCheckBlob(existing, entered);
        this.passphrase = entered;
        return entered;
      } catch (e) {
        // Corruption is not recoverable by retyping — surface it instead of looping.
        if (e instanceof CorruptedVaultError) throw e;
        retry = true;
      }
    }
  }

  get(): string {
    if (!this.passphrase) throw new Error("locked");
    return this.passphrase;
  }

  lock() {
    this.passphrase = null;
  }
}
