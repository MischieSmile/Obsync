/**
 * Is this file binary, for the purposes of "must never be text-merged"?
 *
 * ## Why this exists
 *
 * A three-way text merge on a JPEG is nonsense, but the real damage is not the nonsense
 * — it is the round trip. The merge path used to decode base/local/remote to strings,
 * diff3 them, and re-encode the result. For any file that is not valid UTF-8 that
 * decode+encode is LOSSY: `0x89` becomes `EF BF BD` (U+FFFD). Verified 2026-08-07 —
 * a PNG went `89504e47…` → `efbfbd504e47…`, and because diff3 splits on `0x0A` bytes
 * that occur naturally in binary, it reported a CLEAN merge and the vault file was
 * overwritten with bytes matching neither side. Silent, confident corruption.
 *
 * ## The property that actually matters
 *
 * Not "is this a picture" but **"can this survive a UTF-8 decode/encode round trip
 * unchanged"**. Anything that cannot must go straight to the conflict-file path, which
 * copies raw bytes and never re-encodes. That is why the decisive test below is UTF-8
 * validity rather than a file-type guess.
 *
 * ## The discriminator, in order
 *
 * 1. **Extension hint** — a short list of formats that are binary regardless of what
 *    their bytes happen to look like. A hint only; never the sole basis.
 * 2. **NUL sniff** over the first 8 KB (git's own convention). A NUL byte in a text
 *    note is essentially never intentional.
 * 3. **UTF-8 validity** — decisive. Invalid UTF-8 cannot round-trip, so it is binary
 *    by definition of the property we care about.
 *
 * ## Failure modes, stated honestly
 *
 * - **A text file with a binary extension** (a `.pdf` that is really text) is treated
 *   as binary: you get a conflict file instead of a merge. Safe, mildly annoying.
 * - **A binary file that is valid UTF-8, has no NULs, and has an unknown extension** is
 *   treated as text and will be merged. This is the case the discriminator cannot see.
 *   It cannot corrupt bytes — valid UTF-8 round-trips exactly — so the worst outcome is
 *   a semantically meaningless merge of a format we had no way to recognise. Accepted:
 *   the alternative is refusing to merge anything, which would make ordinary notes
 *   worse to protect a case that barely occurs.
 * - **Cost on large text files**: validity is checked over the whole file. Only the
 *   both-sides-changed merge path calls this, which is rare, and 20 MB validates in
 *   tens of milliseconds.
 */

/** git checks the first 8000 bytes for NUL when deciding if a blob is binary. */
export const SNIFF_BYTES = 8000;

/**
 * Formats that are binary whatever their first bytes look like. Deliberately short —
 * this is a hint that catches the valid-UTF-8-but-not-text case for common attachments,
 * not an attempt to enumerate every format in the world.
 */
const BINARY_EXTENSIONS = new Set([
  // images
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tif", "tiff", "avif", "heic",
  // documents
  "pdf",
  // audio / video
  "mp3", "wav", "flac", "ogg", "oga", "m4a", "aac", "opus",
  "mp4", "m4v", "mov", "avi", "mkv", "webm",
  // archives
  "zip", "gz", "bz2", "xz", "7z", "rar", "tar",
  // fonts and binaries
  "woff", "woff2", "ttf", "otf", "eot", "wasm", "exe", "dll", "so", "dylib",
  // office
  "docx", "xlsx", "pptx", "odt", "ods", "odp",
  // misc opaque
  "psd", "sqlite", "db",
]);

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  // A leading dot is a hidden file, not an extension.
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function hasBinaryExtension(path: string): boolean {
  return BINARY_EXTENSIONS.has(extensionOf(path));
}

function containsNul(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, SNIFF_BYTES);
  for (let i = 0; i < limit; i++) if (bytes[i] === 0) return true;
  return false;
}

/**
 * Strict UTF-8 check. `fatal: true` throws on any invalid sequence, which is exactly
 * the "cannot round-trip" condition — one pass, no allocation of a second copy.
 */
export function isValidUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when this content must NOT be text-merged. `path` is optional; without it the
 * extension hint is skipped and the decision rests on the content alone.
 */
export function isProbablyBinary(bytes: Uint8Array, path?: string): boolean {
  if (path && hasBinaryExtension(path)) return true;
  if (containsNul(bytes)) return true;
  return !isValidUtf8(bytes);
}
