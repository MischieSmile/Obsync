import type { DataAdapter } from "obsidian";

/**
 * Bridge Obsidian's DataAdapter to the fs interface isomorphic-git expects
 * (promise-style: readFile, writeFile, unlink, readdir, mkdir, rmdir, stat, lstat,
 * plus readlink/symlink stubs that throw ENOSYS — we never use symlinks).
 * This is what makes git work identically on desktop AND mobile.
 * Paths are vault-relative; root everything under the shadow dir.
 *
 * Two mismatches between the two interfaces drive most of the code below:
 *  - DataAdapter.stat() RESOLVES to null for a missing path; isomorphic-git detects
 *    absence by catching an error and reading err.code === 'ENOENT'. A null that
 *    isn't converted into a throw reads as "this path exists" and corrupts the repo.
 *  - DataAdapter.list() returns full vault-relative paths; readdir() must return
 *    bare entry names.
 */

/** Node-shaped fs error. isomorphic-git branches on `.code`, never on the message. */
export interface FsError extends Error {
  code: string;
  errno?: number;
  syscall?: string;
  path?: string;
}

const ERRNO: Record<string, number> = {
  ENOENT: -2,
  EEXIST: -17,
  ENOTDIR: -20,
  EISDIR: -21,
  ENOSYS: -38,
};

const MESSAGE: Record<string, string> = {
  ENOENT: "no such file or directory",
  EEXIST: "file already exists",
  ENOTDIR: "not a directory",
  EISDIR: "illegal operation on a directory",
  ENOSYS: "function not implemented",
};

function fsError(code: string, syscall: string, path: string, cause?: unknown): FsError {
  const err = new Error(`${code}: ${MESSAGE[code] ?? code}, ${syscall} '${path}'`, { cause }) as FsError;
  err.code = code;
  err.errno = ERRNO[code];
  err.syscall = syscall;
  err.path = path;
  return err;
}

/** Join + normalize into a vault-relative path. Collapses '', '.', '..' and stray slashes. */
export function joinPath(root: string, filepath: string): string {
  const parts: string[] = [];
  for (const segment of `${root}/${filepath}`.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return parts.join("/");
}

function baseName(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
}

/**
 * Uint8Array -> ArrayBuffer, copying only when the view doesn't span its whole buffer.
 *
 * Do NOT use data.slice() here. isomorphic-git hands us Node Buffers on desktop, and
 * Buffer.prototype.slice is an alias for subarray — it returns a VIEW, not a copy — so
 * `.slice().buffer` yields the shared 8KB Buffer pool rather than just our bytes. That
 * silently writes kilobytes of unrelated heap memory into every git object.
 */
function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  if (data.byteOffset === 0 && data.byteLength === data.buffer.byteLength) {
    return data.buffer as ArrayBuffer;
  }
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy.buffer;
}

function encodingOf(options: unknown): string | undefined {
  if (typeof options === "string") return options;
  if (options && typeof options === "object" && "encoding" in options) {
    const encoding = (options as { encoding?: string | null }).encoding;
    return encoding ?? undefined;
  }
  return undefined;
}

/** isomorphic-git reads mtimeMs/size to decide whether a working-tree file is unchanged. */
function toStats(stat: { type: "file" | "folder"; ctime: number; mtime: number; size: number }) {
  const isDir = stat.type === "folder";
  return {
    type: isDir ? "dir" : "file",
    mode: isDir ? 0o040755 : 0o100644,
    size: isDir ? 0 : stat.size,
    ino: 0,
    dev: 0,
    uid: 1,
    gid: 1,
    ctimeMs: stat.ctime,
    mtimeMs: stat.mtime,
    ctimeSeconds: Math.floor(stat.ctime / 1000),
    mtimeSeconds: Math.floor(stat.mtime / 1000),
    isFile: () => !isDir,
    isDirectory: () => isDir,
    isSymbolicLink: () => false,
  };
}

export function createGitFs(adapter: DataAdapter, root: string) {
  const resolve = (filepath: string) => joinPath(root, filepath);

  const stat = async (filepath: string, syscall: string) => {
    const path = resolve(filepath);
    const stat = await adapter.stat(path);
    if (!stat) throw fsError("ENOENT", syscall, path);
    return toStats(stat);
  };

  const promises = {
    async readFile(filepath: string, options?: unknown): Promise<Uint8Array | string> {
      const path = resolve(filepath);
      try {
        if (encodingOf(options)) return await adapter.read(path);
        return new Uint8Array(await adapter.readBinary(path));
      } catch (e) {
        // DataAdapter throws platform-specific errors for a missing file. isomorphic-git
        // treats any read failure as absence, so normalizing to ENOENT loses nothing —
        // the original is preserved as `cause` for debugging.
        throw fsError("ENOENT", "open", path, e);
      }
    },

    async writeFile(filepath: string, data: Uint8Array | string, options?: unknown): Promise<void> {
      const path = resolve(filepath);
      if (typeof data === "string") await adapter.write(path, data);
      else await adapter.writeBinary(path, toArrayBuffer(data));
    },

    async unlink(filepath: string): Promise<void> {
      const path = resolve(filepath);
      try {
        await adapter.remove(path);
      } catch (e) {
        throw fsError("ENOENT", "unlink", path, e);
      }
    },

    async readdir(filepath: string): Promise<string[]> {
      const path = resolve(filepath);
      const entry = await adapter.stat(path);
      if (!entry) throw fsError("ENOENT", "scandir", path);
      if (entry.type !== "folder") throw fsError("ENOTDIR", "scandir", path);
      const listed = await adapter.list(path);
      // list() yields full vault-relative paths; readdir() contracts to bare names.
      return [...listed.folders, ...listed.files].map(baseName).sort();
    },

    async mkdir(filepath: string): Promise<void> {
      const path = resolve(filepath);
      // isomorphic-git's mkdirp treats EEXIST as success and recurses on ENOENT.
      if (await adapter.exists(path)) throw fsError("EEXIST", "mkdir", path);
      await adapter.mkdir(path);
    },

    async rmdir(filepath: string, options?: { recursive?: boolean }): Promise<void> {
      const path = resolve(filepath);
      await adapter.rmdir(path, options?.recursive ?? false);
    },

    stat(filepath: string) {
      return stat(filepath, "stat");
    },

    // No symlinks in the shadow repo, so lstat never needs to differ from stat.
    lstat(filepath: string) {
      return stat(filepath, "lstat");
    },

    async readlink(filepath: string): Promise<never> {
      throw fsError("ENOSYS", "readlink", resolve(filepath));
    },

    async symlink(_target: string, filepath: string): Promise<never> {
      throw fsError("ENOSYS", "symlink", resolve(filepath));
    },
  };

  return { promises };
}
