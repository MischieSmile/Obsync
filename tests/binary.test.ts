import { describe, expect, it } from "vitest";
import { hasBinaryExtension, isProbablyBinary, isValidUtf8 } from "../src/binary";
import { PNG_1X1, VALID_UTF8_BINARY, WITH_NULS, sameBytes } from "./binaryFixtures";

/**
 * The discriminator that keeps binary out of diff3. Its job is not "recognise images",
 * it is "refuse anything that cannot survive a UTF-8 round trip" — see src/binary.ts.
 */
describe("binary discriminator", () => {
  it("classifies a real PNG as binary", () => {
    expect(isProbablyBinary(PNG_1X1, "Attachments/pic.png")).toBe(true);
    // Content alone is enough here: 0x89 is not a valid UTF-8 lead byte.
    expect(isProbablyBinary(PNG_1X1)).toBe(true);
  });

  it("classifies NUL-containing content as binary from content alone", () => {
    expect(isProbablyBinary(WITH_NULS)).toBe(true);
    expect(isProbablyBinary(WITH_NULS, "notes/weird.md")).toBe(true);
  });

  it("classifies ordinary notes as text, including non-ASCII and CRLF", () => {
    const enc = new TextEncoder();
    expect(isProbablyBinary(enc.encode("# Ideas\n\ncafé ☕ — em dash\n"), "Ideas.md")).toBe(false);
    expect(isProbablyBinary(enc.encode("line one\r\nline two\r\n"), "crlf.md")).toBe(false);
    expect(isProbablyBinary(new Uint8Array(0), "empty.md")).toBe(false);
  });

  it("catches valid-UTF-8-but-not-text ONLY via the extension hint", () => {
    // The documented hard case: content sniffing cannot see this.
    expect(isValidUtf8(VALID_UTF8_BINARY)).toBe(true);
    expect(isProbablyBinary(VALID_UTF8_BINARY)).toBe(false); // no path: undetectable
    expect(isProbablyBinary(VALID_UTF8_BINARY, "Attachments/clip.mp3")).toBe(true);
  });

  it("treats a text file with a binary extension as binary, and says why that is safe", () => {
    const enc = new TextEncoder();
    // A .pdf that is really text loses merging and gets a conflict file instead.
    // That is the deliberate trade: safe, mildly annoying, never corrupting.
    expect(isProbablyBinary(enc.encode("actually plain text\n"), "doc.pdf")).toBe(true);
  });

  it("ignores a leading dot, which is a hidden file rather than an extension", () => {
    expect(hasBinaryExtension(".png")).toBe(false);
    expect(hasBinaryExtension("a/.gitignore")).toBe(false);
    expect(hasBinaryExtension("a/pic.PNG")).toBe(true); // case-insensitive
  });

  it("does not mistake a dot in a folder name for an extension", () => {
    expect(hasBinaryExtension("Notes.old/entry")).toBe(false);
  });

  it("confirms the property it exists to protect: invalid UTF-8 cannot round-trip", () => {
    const dec = new TextDecoder();
    const enc = new TextEncoder();
    const roundTripped = enc.encode(dec.decode(PNG_1X1));
    // This is the corruption the discriminator prevents reaching the merge path.
    expect(sameBytes(PNG_1X1, roundTripped)).toBe(false);
    // Whereas anything it calls text round-trips exactly.
    const text = enc.encode("café ☕\n");
    expect(sameBytes(text, enc.encode(dec.decode(text)))).toBe(true);
  });
});
