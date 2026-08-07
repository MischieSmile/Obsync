import { describe, expect, it } from "vitest";
import { conflictFileName, mergeNote } from "../src/merge";

/** Merge and assert it came out clean, returning the merged text. */
function mergedText(base: string, local: string, remote: string): string {
  const result = mergeNote(base, local, remote);
  if (!result.ok) throw new Error("expected a clean merge");
  return result.merged;
}

describe("mergeNote", () => {
  it("returns the input unchanged when neither side edited", () => {
    const note = "# Ideas\n\n- one\n- two\n";
    expect(mergedText(note, note, note)).toBe(note);
  });

  it("takes the local side when only local edited", () => {
    const base = "# Ideas\n\n- one\n- two\n";
    const local = "# Ideas\n\n- one\n- two\n- three\n";
    expect(mergedText(base, local, base)).toBe(local);
  });

  it("takes the remote side when only remote edited", () => {
    const base = "# Ideas\n\n- one\n- two\n";
    const remote = "# Ideas\n\n- zero\n- one\n- two\n";
    expect(mergedText(base, base, remote)).toBe(remote);
  });

  it("combines edits to different regions of the note", () => {
    const base = "# Ideas\n\nintro\n\n- one\n- two\n\noutro\n";
    const local = "# Ideas\n\nintro edited locally\n\n- one\n- two\n\noutro\n";
    const remote = "# Ideas\n\nintro\n\n- one\n- two\n- three\n\noutro\n";
    expect(mergedText(base, local, remote)).toBe(
      "# Ideas\n\nintro edited locally\n\n- one\n- two\n- three\n\noutro\n"
    );
  });

  it("treats an identical edit on both sides as clean, not conflicting", () => {
    const base = "- one\n- two\n";
    const both = "- one\n- two\n- three\n";
    expect(mergedText(base, both, both)).toBe(both);
  });

  it("merges an append on one side with a prepend on the other", () => {
    const base = "middle\n";
    expect(mergedText(base, "top\nmiddle\n", "middle\nbottom\n")).toBe("top\nmiddle\nbottom\n");
  });

  it("merges a deletion on one side with an unrelated edit on the other", () => {
    const base = "a\nb\nc\nd\ne\n";
    expect(mergedText(base, "a\nc\nd\ne\n", "a\nb\nc\nd\nE\n")).toBe("a\nc\nd\nE\n");
  });

  it("reports a conflict when both sides change the same line differently", () => {
    const base = "title: draft\n";
    expect(mergeNote(base, "title: local version\n", "title: remote version\n")).toEqual({ ok: false });
  });

  it("reports a conflict when one side edits a line the other deleted", () => {
    const base = "a\nb\nc\n";
    expect(mergeNote(base, "a\nc\n", "a\nb edited\nc\n")).toEqual({ ok: false });
  });

  it("never emits conflict markers, even for a conflicting merge", () => {
    const base = "line\n";
    const result = mergeNote(base, "local line\n", "remote line\n");
    expect(result.ok).toBe(false);
    // A clean merge is the only path that produces text; there is no marker branch.
    expect(JSON.stringify(result)).not.toContain("<<<");
  });

  it("handles an empty base (a note created independently on both sides)", () => {
    expect(mergeNote("", "local content\n", "remote content\n").ok).toBe(false);
  });

  it("merges into an empty local note without dropping the remote side", () => {
    expect(mergedText("", "", "remote content\n")).toBe("remote content\n");
  });

  it("preserves a missing trailing newline", () => {
    expect(mergedText("a\nb", "a\nb", "a\nb")).toBe("a\nb");
  });

  it("preserves CRLF line endings instead of rewriting the whole file", () => {
    const base = "# Title\r\n\r\nbody\r\n";
    const remote = "# Title\r\n\r\nbody\r\nmore\r\n";
    expect(mergedText(base, base, remote)).toBe(remote);
  });

  it("merges large notes where the change is far from the start", () => {
    const filler = Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
    const base = `${filler}\n`;
    const local = `${filler}\nlocal tail\n`;
    const remote = `prepended\n${filler}\n`;
    expect(mergedText(base, local, remote)).toBe(`prepended\n${filler}\nlocal tail\n`);
  });
});

describe("conflictFileName", () => {
  const when = new Date("2026-08-07T12:34:56Z");

  it("inserts the marker before the extension", () => {
    expect(conflictFileName("Notes/Ideas.md", "phone", when)).toBe(
      "Notes/Ideas (conflict from phone 2026-08-07).md"
    );
  });

  it("handles a note at the vault root", () => {
    expect(conflictFileName("Ideas.md", "laptop", when)).toBe("Ideas (conflict from laptop 2026-08-07).md");
  });

  it("does not rewrite a directory that contains a dot", () => {
    // The naive lastIndexOf('.') over the whole path finds the dot in "Notes.old"
    // and produces "Notes (conflict from ...).old/c" — a different directory.
    expect(conflictFileName("Notes.old/c", "phone", when)).toBe(
      "Notes.old/c (conflict from phone 2026-08-07)"
    );
  });

  it("treats a leading dot as a hidden name, not an extension", () => {
    expect(conflictFileName("Notes/.hidden", "phone", when)).toBe(
      "Notes/.hidden (conflict from phone 2026-08-07)"
    );
  });

  it("keeps only the last extension of a multi-dot name", () => {
    expect(conflictFileName("archive.tar.gz", "phone", when)).toBe(
      "archive.tar (conflict from phone 2026-08-07).gz"
    );
  });

  it("produces a path that stays in the same folder", () => {
    const original = "a/b/c/deep.md";
    expect(conflictFileName(original, "d", when).startsWith("a/b/c/")).toBe(true);
  });
});
