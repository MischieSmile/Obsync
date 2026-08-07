import type { DataAdapter } from "obsidian";

/**
 * Tracks, per vault-relative note path:
 *  - sha256 of plaintext at last successful sync  (change detection: ciphertext is
 *    non-deterministic, so this index is the ONLY correct way to detect edits)
 *  - base snapshot: the last-synced plaintext itself, stored under baseDir,
 *    used as the ancestor for diff3 merges.
 * Persisted in the plugin data dir (index as JSON, snapshots as files).
 *
 * Both halves are a DISPOSABLE CACHE and every read degrades instead of throwing:
 *  - a lost index makes every note look changed, costing one bulk re-encrypt
 *  - a lost base snapshot costs a conflict file on the next divergent sync
 * Neither may ever block a sync or destroy a note.
 */
export interface IndexEntry {
  sha256: string;
  /** ms since epoch, for diagnostics only — never used for change detection. */
  syncedAt: number;
}

interface PersistedIndex {
  version: 1;
  entries: Record<string, IndexEntry>;
}

const INDEX_VERSION = 1;
const decoder = new TextDecoder();

export class HashIndex {
  private entries = new Map<string, IndexEntry>();
  private loaded = false;

  constructor(private adapter: DataAdapter, private dataDir: string) {}

  private get indexPath(): string {
    return `${this.dataDir}/index.json`;
  }

  private get baseDir(): string {
    return `${this.dataDir}/base`;
  }

  private basePathFor(notePath: string): string {
    return `${this.baseDir}/${notePath}`;
  }

  /**
   * Load once. Every cycle calls this, because a manual sync can be the first thing
   * that ever runs — a startup sync that never happened (no repo URL yet, or offline)
   * would otherwise leave the index empty and make every note look changed.
   */
  async ensureLoaded(): Promise<void> {
    if (!this.loaded) await this.load();
  }

  /** Never throws: a missing or unparseable index just means "nothing is synced yet". */
  async load(): Promise<void> {
    this.loaded = true;
    this.entries = new Map();
    try {
      const raw = await this.adapter.read(this.indexPath);
      const parsed = JSON.parse(raw) as PersistedIndex;
      if (parsed?.version !== INDEX_VERSION || typeof parsed.entries !== "object") return;
      for (const [path, entry] of Object.entries(parsed.entries)) {
        if (entry && typeof entry.sha256 === "string") {
          this.entries.set(path, { sha256: entry.sha256, syncedAt: entry.syncedAt ?? 0 });
        }
      }
    } catch {
      // Absent, unreadable or corrupt — start empty and re-sync from scratch.
    }
  }

  async save(): Promise<void> {
    const persisted: PersistedIndex = {
      version: INDEX_VERSION,
      entries: Object.fromEntries(this.entries),
    };
    await this.ensureDir(this.dataDir);
    await this.adapter.write(this.indexPath, JSON.stringify(persisted));
  }

  get(path: string): IndexEntry | undefined {
    return this.entries.get(path);
  }

  /** Every path known to be synced. Used to spot notes deleted while we weren't looking. */
  paths(): string[] {
    return [...this.entries.keys()];
  }

  /** True when the note differs from what we last synced (including never-synced). */
  async hasChanged(path: string, plaintext: Uint8Array): Promise<boolean> {
    const entry = this.entries.get(path);
    if (!entry) return true;
    return entry.sha256 !== (await sha256Hex(plaintext));
  }

  /**
   * Record a successful sync: update the hash and rewrite the base snapshot.
   * Callers batch these and save() once, so this does not persist the index.
   */
  async setSynced(path: string, plaintext: Uint8Array, now = Date.now()): Promise<void> {
    const sha256 = await sha256Hex(plaintext);
    const target = this.basePathFor(path);
    await this.ensureDir(parentOf(target));
    await this.adapter.writeBinary(target, toArrayBuffer(plaintext));
    this.entries.set(path, { sha256, syncedAt: now });
  }

  /** Forget a note. A base snapshot that won't delete is left behind, not fatal. */
  async remove(path: string): Promise<void> {
    this.entries.delete(path);
    try {
      await this.adapter.remove(this.basePathFor(path));
    } catch {
      // Already gone, or unreadable. The entry is what matters.
    }
  }

  /**
   * The ancestor for a three-way merge, or null when we don't have one.
   * Null is an ordinary outcome, not an error: the caller falls back to writing a
   * conflict file rather than merging. See CLAUDE.md for the v2 that reconstructs
   * this by decrypting the last-synced blob from the shadow repo instead.
   */
  async readBase(path: string): Promise<string | null> {
    const bytes = await this.readBaseBytes(path);
    return bytes === null ? null : decoder.decode(bytes);
  }

  async readBaseBytes(path: string): Promise<Uint8Array | null> {
    try {
      return new Uint8Array(await this.adapter.readBinary(this.basePathFor(path)));
    } catch {
      return null;
    }
  }

  /** Create a directory and any missing parents. Obsidian's mkdir isn't reliably recursive. */
  private async ensureDir(dir: string): Promise<void> {
    if (!dir) return;
    const segments = dir.split("/").filter(Boolean);
    for (let i = 1; i <= segments.length; i++) {
      const partial = segments.slice(0, i).join("/");
      if (!(await this.adapter.exists(partial))) {
        try {
          await this.adapter.mkdir(partial);
        } catch {
          // Raced with another writer, or already present. Later writes will surface
          // a genuine problem.
        }
      }
    }
  }
}

function parentOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

/** See the same trap in fsAdapter: Buffer.prototype.slice returns a view, not a copy. */
function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  if (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength) {
    return data.buffer as ArrayBuffer;
  }
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy.buffer;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  // Cast: TS types digest() as taking BufferSource (ArrayBuffer-backed), but a plain
  // Uint8Array is ArrayBufferLike-backed. Safe — we never hand it a SharedArrayBuffer.
  const d = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
