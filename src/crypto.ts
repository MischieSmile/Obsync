import type ObsyncPlugin from "./main";

export const CHECK_BLOB_PATH = ".vault-check.gpg";
export const CHECK_PLAINTEXT = "obsync-check-v1";

/** Symmetric OpenPGP encryption. Binary format, max S2K iterations. */
export async function encryptBytes(plaintext: Uint8Array, passphrase: string): Promise<Uint8Array> {
  // TODO: openpgp.encrypt({ message: await openpgp.createMessage({ binary: plaintext }),
  //   passwords: [passphrase], format: 'binary', config: { s2kIterationCountByte: 255 } })
  throw new Error("not implemented");
}

/** Throws on wrong passphrase or corrupted data. NEVER write partial output to the vault. */
export async function decryptBytes(ciphertext: Uint8Array, passphrase: string): Promise<Uint8Array> {
  // TODO: openpgp.decrypt({ message: await openpgp.readMessage({ binaryMessage: ciphertext }),
  //   passwords: [passphrase], format: 'binary' })
  throw new Error("not implemented");
}

/**
 * Holds the passphrase in memory ONLY. Never persisted, never logged.
 * ensureUnlocked(): if locked, open a modal; verify by decrypting the check blob
 * (create it on first-ever sync). Wrong passphrase -> re-prompt.
 * Auto-lock: if settings.autoLockMinutes > 0, wipe after idle; next sync re-prompts.
 */
export class PassphraseSession {
  private passphrase: string | null = null;
  constructor(private plugin: ObsyncPlugin) {}
  async ensureUnlocked(): Promise<string> { /* TODO modal + verify */ throw new Error("not implemented"); }
  get(): string { if (!this.passphrase) throw new Error("locked"); return this.passphrase; }
  lock() { this.passphrase = null; }
}
