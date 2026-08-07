/**
 * Tracks, per vault-relative note path:
 *  - sha256 of plaintext at last successful sync  (change detection: ciphertext is
 *    non-deterministic, so this index is the ONLY correct way to detect edits)
 *  - base snapshot: the last-synced plaintext itself, stored under baseDir,
 *    used as the ancestor for diff3 merges.
 * Persisted in the plugin data dir (index as JSON, snapshots as files).
 */
export interface IndexEntry { sha256: string; }

export class HashIndex {
  // TODO: load()/save(), get(path), setSynced(path, plaintext) [updates hash + snapshot],
  // remove(path), readBase(path): Promise<string | null>
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  // Cast: TS types digest() as taking BufferSource (ArrayBuffer-backed), but a plain
  // Uint8Array is ArrayBufferLike-backed. Safe — we never hand it a SharedArrayBuffer.
  const d = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
