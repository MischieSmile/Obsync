import type { DataAdapter } from "obsidian";

/**
 * In-memory stand-in for Obsidian's DataAdapter, mirroring the behaviours the fs
 * adapter has to paper over:
 *  - stat() RESOLVES null for a missing path instead of throwing
 *  - list() returns full vault-relative paths, not bare entry names
 *  - write() does NOT create missing parent directories, it throws
 * Getting these wrong in the fake would make the tests pass against a fiction.
 */
export class FakeAdapter {
  private files = new Map<string, { data: Uint8Array; ctime: number; mtime: number }>();
  private folders = new Set<string>([""]);
  private clock = 1_700_000_000_000;
  private unreadable = new Set<string>();
  private undeletable = new Set<string>();
  private frozenMtime = new Set<string>();

  /** Simulate a snapshot that exists but can't be read (permissions, sync conflict). */
  breakRead(path: string): void {
    this.unreadable.add(path);
  }

  /**
   * Make overwrites of this path keep the previous mtime — a same-second rewrite.
   *
   * The clock below advances a full second per write, so by default no two writes can
   * ever share an mtime. That is a fiction, and a load-bearing one: isomorphic-git's
   * compareStats compares WHOLE SECONDS only (nanoseconds are normalised and then
   * never looked at) and implements no racy-clean re-check, so it treats a file as
   * unchanged whenever size and mtime-in-seconds match the index. The sync cycle
   * really does write the same shadow path twice within a few milliseconds — check the
   * remote blob out, then re-encrypt the local version over it — and encryption is
   * size-stable. Without this, the fake guarantees a collision the real world does not.
   */
  freezeMtime(path: string): void {
    this.frozenMtime.add(path);
  }

  /** Simulate a file that refuses to delete. */
  breakRemove(path: string): void {
    this.undeletable.add(path);
  }

  private parentOf(path: string): string {
    const slash = path.lastIndexOf("/");
    return slash === -1 ? "" : path.slice(0, slash);
  }

  private requireParent(path: string): void {
    const parent = this.parentOf(path);
    if (!this.folders.has(parent)) {
      throw new Error(`ENOENT: missing parent directory '${parent}'`);
    }
  }

  /** Every path the fake currently holds — used to assert shadow-dir rooting. */
  snapshot(): string[] {
    return [...this.files.keys()].sort();
  }

  /** Raw stored bytes, bypassing the fault injection above. */
  readBytes(path: string): Uint8Array {
    return this.files.get(path)?.data ?? new Uint8Array(0);
  }

  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.folders.has(path);
  }

  async stat(path: string) {
    const file = this.files.get(path);
    if (file) {
      return { type: "file" as const, ctime: file.ctime, mtime: file.mtime, size: file.data.byteLength };
    }
    if (this.folders.has(path)) {
      return { type: "folder" as const, ctime: 0, mtime: 0, size: 0 };
    }
    return null;
  }

  async read(path: string): Promise<string> {
    return new TextDecoder().decode(await this.readBinaryBytes(path));
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    const bytes = await this.readBinaryBytes(path);
    return bytes.slice().buffer;
  }

  private async readBinaryBytes(path: string): Promise<Uint8Array> {
    if (this.unreadable.has(path)) throw new Error(`EACCES: permission denied '${path}'`);
    const file = this.files.get(path);
    if (!file) throw new Error(`ENOENT: no such file '${path}'`);
    return file.data;
  }

  async write(path: string, data: string): Promise<void> {
    await this.writeBytes(path, new TextEncoder().encode(data));
  }

  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    await this.writeBytes(path, new Uint8Array(data));
  }

  private async writeBytes(path: string, data: Uint8Array): Promise<void> {
    this.requireParent(path);
    const existing = this.files.get(path);
    this.clock += 1000;
    const keepMtime = existing !== undefined && this.frozenMtime.has(path);
    this.files.set(path, {
      data,
      ctime: existing?.ctime ?? this.clock,
      mtime: keepMtime ? existing.mtime : this.clock,
    });
  }

  async remove(path: string): Promise<void> {
    if (this.undeletable.has(path)) throw new Error(`EACCES: permission denied '${path}'`);
    if (!this.files.delete(path)) throw new Error(`ENOENT: no such file '${path}'`);
  }

  async mkdir(path: string): Promise<void> {
    this.mkdirSync(path);
  }

  /** Test-setup helper: create a directory tree without awaiting. */
  mkdirSync(path: string): void {
    // Obsidian creates intermediate directories; mirror that.
    const segments = path.split("/").filter(Boolean);
    for (let i = 1; i <= segments.length; i++) {
      this.folders.add(segments.slice(0, i).join("/"));
    }
  }

  async rmdir(path: string, recursive: boolean): Promise<void> {
    if (!this.folders.has(path)) throw new Error(`ENOENT: no such directory '${path}'`);
    const prefix = `${path}/`;
    if (recursive) {
      for (const key of [...this.files.keys()]) if (key.startsWith(prefix)) this.files.delete(key);
      for (const key of [...this.folders]) if (key.startsWith(prefix)) this.folders.delete(key);
    }
    this.folders.delete(path);
  }

  async list(path: string): Promise<{ files: string[]; folders: string[] }> {
    const files = [...this.files.keys()].filter((key) => this.parentOf(key) === path);
    const folders = [...this.folders].filter((key) => key !== "" && this.parentOf(key) === path);
    return { files, folders };
  }
}

/** The fake only implements the DataAdapter surface the fs adapter actually touches. */
export function asDataAdapter(fake: FakeAdapter): DataAdapter {
  return fake as unknown as DataAdapter;
}
