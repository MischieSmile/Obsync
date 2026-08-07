/**
 * Binary fixtures shared by every layer's round-trip test.
 *
 * Three shapes, each chosen to break a different assumption:
 *  - PNG: real file signature whose first byte (0x89) is an invalid UTF-8 lead byte.
 *  - NUL bytes: what git itself sniffs for, and what a text editor would truncate at.
 *  - Valid UTF-8 that is NOT text: the discriminator's hard case — decodes cleanly, so
 *    only the extension hint can catch it.
 */

/** A real 1x1 transparent PNG, 67 bytes. Not a made-up header — a decodable image. */
export const PNG_1X1 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

/** Contains NUL bytes and a lone 0xFF — invalid UTF-8 and NUL-sniffable. */
export const WITH_NULS = new Uint8Array([
  0x68, 0x69, 0x00, 0x00, 0x01, 0x02, 0x00, 0xff, 0xfe, 0x0a, 0x00, 0x7f,
]);

/**
 * Every byte 0x01-0x7F repeated: entirely valid UTF-8, no NULs, but plainly not text.
 * Content sniffing CANNOT classify this — only the extension hint can, which is exactly
 * the documented limitation in src/binary.ts.
 */
export const VALID_UTF8_BINARY = new Uint8Array(
  Array.from({ length: 254 }, (_, i) => (i % 127) + 1)
);

/** A binary blob whose 0x0A bytes give diff3 "lines" it will happily merge. */
export function mergeableBinary(early: number, late: number): Uint8Array {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0a, early, 0xff, 0xfe, 0x0a, 0x01, 0x02, 0x0a, late, 0xd8,
  ]);
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function toHex(a: Uint8Array): string {
  return Array.from(a).map((b) => b.toString(16).padStart(2, "0")).join("");
}
