import type { DataAdapter } from "obsidian";

/**
 * Bridge Obsidian's DataAdapter to the fs interface isomorphic-git expects
 * (promise-style: readFile, writeFile, unlink, readdir, mkdir, rmdir, stat, lstat,
 * plus readlink/symlink stubs that throw ENOSYS — we never use symlinks).
 * This is what makes git work identically on desktop AND mobile.
 * Paths are vault-relative; root everything under the shadow dir.
 * Careful with: binary reads (readBinary/writeBinary), ENOENT error shapes
 * (isomorphic-git checks err.code === 'ENOENT'), and stat.type/'file'|'dir'.
 */
export function createGitFs(adapter: DataAdapter, root: string) {
  // TODO implement; unit-test against isomorphic-git init/add/commit in-memory first.
  return { promises: {} as any };
}
