/**
 * Three-way merge with node-diff3.
 * mergeNote(base, local, remote):
 *  - clean merge -> { ok: true, merged }
 *  - genuine overlap -> { ok: false } and caller writes remote side as
 *    "<name> (conflict from <device> <date>).md" next to the original + Notice.
 * NEVER emit <<<<<<< conflict markers into a note. NEVER drop either side.
 */
export type MergeResult = { ok: true; merged: string } | { ok: false };

export function mergeNote(base: string, local: string, remote: string): MergeResult {
  // TODO: diff3Merge on line arrays; ok when no conflict hunks.
  return { ok: false };
}

export function conflictFileName(originalPath: string, device: string, when: Date): string {
  // "Notes/Ideas.md" -> "Notes/Ideas (conflict from phone 2026-08-07).md"
  const dot = originalPath.lastIndexOf(".");
  const stem = dot === -1 ? originalPath : originalPath.slice(0, dot);
  const ext = dot === -1 ? "" : originalPath.slice(dot);
  return `${stem} (conflict from ${device} ${when.toISOString().slice(0, 10)})${ext}`;
}
