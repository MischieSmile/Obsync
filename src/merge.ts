import { diff3Merge } from "node-diff3";

/**
 * Three-way merge with node-diff3.
 * mergeNote(base, local, remote):
 *  - clean merge -> { ok: true, merged }
 *  - genuine overlap -> { ok: false } and caller writes remote side as
 *    "<name> (conflict from <device> <date>).md" next to the original + Notice.
 * NEVER emit <<<<<<< conflict markers into a note. NEVER drop either side.
 */
export type MergeResult = { ok: true; merged: string } | { ok: false };

/**
 * Split into lines for merging. Splitting on "\n" alone leaves any "\r" attached to
 * the end of the line, so CRLF notes round-trip unchanged instead of being rewritten.
 */
function toLines(text: string): string[] {
  return text.split("\n");
}

export function mergeNote(base: string, local: string, remote: string): MergeResult {
  // node-diff3 takes (a=ours, o=ancestor, b=theirs). Passing arrays rather than
  // strings is deliberate: given a string it would split on its own separator.
  const regions = diff3Merge(toLines(local), toLines(base), toLines(remote), {
    // Both sides making the identical edit is not a conflict.
    excludeFalseConflicts: true,
  });

  const merged: string[] = [];
  for (const region of regions) {
    if (region.conflict) return { ok: false };
    if (region.ok) merged.push(...region.ok);
  }
  return { ok: true, merged: merged.join("\n") };
}

export function conflictFileName(originalPath: string, device: string, when: Date): string {
  // "Notes/Ideas.md" -> "Notes/Ideas (conflict from phone 2026-08-07).md"
  const slash = originalPath.lastIndexOf("/");
  const dir = slash === -1 ? "" : originalPath.slice(0, slash + 1);
  const name = originalPath.slice(slash + 1);

  // Look for the extension only within the file name. Searching the whole path would
  // find a dot in a directory name ("Notes.old/c") and rewrite the directory.
  const dot = name.lastIndexOf(".");
  // A leading dot is a hidden file, not an extension: ".gitignore" has no stem.
  const hasExtension = dot > 0;
  const stem = hasExtension ? name.slice(0, dot) : name;
  const ext = hasExtension ? name.slice(dot) : "";

  return `${dir}${stem} (conflict from ${device} ${when.toISOString().slice(0, 10)})${ext}`;
}
