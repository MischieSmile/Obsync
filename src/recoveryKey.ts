/**
 * Recovery keys: the raw vault key, written down in a form a human can retype.
 *
 * ## Why this shape
 *
 * The thing being encoded is the 32-byte master key itself, so the encoding has to
 * survive being written on paper, read back weeks later, and typed on a phone keyboard.
 * That rules out base64 (case-sensitive, `+/=`, and `l`/`I`/`0`/`O` confusions) and
 * argues for **Crockford base32**: a 32-symbol alphabet that deliberately omits I, L, O
 * and U, is case-insensitive, and maps the characters people actually confuse
 * (`I`/`l` → `1`, `O` → `0`) back to the right symbol on input.
 *
 * A **checksum is not optional** here. Without one, a single mistyped character yields a
 * different-but-valid-looking 32-byte key, and the failure surfaces much later as
 * "decryption failed" — indistinguishable from a corrupted vault. Two bytes of
 * SHA-256 over the key are appended, so a typo is caught at parse time and can be
 * reported as a typo.
 *
 * Grouping into blocks of five with hyphens is purely for transcription accuracy; all
 * separators and whitespace are ignored on input.
 *
 * ## What this is NOT
 *
 * It is not a second factor and not a wrapped key — it IS the vault key in plain form.
 * Anyone holding it can decrypt everything, without the passphrase. The UI must say so
 * wherever it is displayed.
 */

/** Crockford base32: no I, L, O, U. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Confusable characters, normalised on input rather than rejected. */
const NORMALISE: Record<string, string> = { O: "0", I: "1", L: "1", U: "V" };

/**
 * Tags the string as ours, so the unlock field can tell a key from a passphrase.
 *
 * Note the `O`: this is the human-facing spelling, and normalisation maps `O`→`0`, so
 * comparisons use NORMALISED_PREFIX below rather than this string. A user who reads the
 * character as a zero and types it that way is therefore also correct.
 */
export const RECOVERY_PREFIX = "OBSY1";

const KEY_BYTES = 32;
const CHECK_BYTES = 2;
const GROUP = 5;

function encodeBase32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function decodeBase32(text: string): Uint8Array | null {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of text) {
    const index = ALPHABET.indexOf(ch);
    if (index === -1) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

async function checksumOf(key: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", key as BufferSource);
  return new Uint8Array(digest).slice(0, CHECK_BYTES);
}

/** "OBSY1-ABCDE-FGHIJ-…" — the key plus a 2-byte checksum, grouped for transcription. */
export async function formatRecoveryKey(key: Uint8Array): Promise<string> {
  if (key.length !== KEY_BYTES) throw new Error(`Recovery key must wrap ${KEY_BYTES} bytes`);
  const payload = new Uint8Array(KEY_BYTES + CHECK_BYTES);
  payload.set(key, 0);
  payload.set(await checksumOf(key), KEY_BYTES);

  const encoded = encodeBase32(payload);
  const groups: string[] = [];
  for (let i = 0; i < encoded.length; i += GROUP) groups.push(encoded.slice(i, i + GROUP));
  return [RECOVERY_PREFIX, ...groups].join("-");
}

export type RecoveryKeyParse =
  /** Not recovery-key shaped at all — treat the input as a passphrase. */
  | { kind: "not-a-key" }
  /** Recovery-key shaped, but the checksum failed: almost certainly a typo. */
  | { kind: "bad-checksum" }
  | { kind: "ok"; key: Uint8Array };

/** Cheap shape test, so the unlock field can route input without parsing it. */
export function looksLikeRecoveryKey(input: string): boolean {
  return normalise(input).startsWith(normalisedPrefix());
}

/** The prefix as it appears AFTER normalisation — what comparisons must use. */
function normalisedPrefix(): string {
  return normalise(RECOVERY_PREFIX);
}

function normalise(input: string): string {
  return input
    .toUpperCase()
    .replace(/[\s\-_]/g, "")
    .replace(/[OILU]/g, (c) => NORMALISE[c] ?? c);
}

export async function parseRecoveryKey(input: string): Promise<RecoveryKeyParse> {
  const cleaned = normalise(input);
  const prefix = normalisedPrefix();
  if (!cleaned.startsWith(prefix)) return { kind: "not-a-key" };

  const body = cleaned.slice(prefix.length);
  const decoded = decodeBase32(body);
  // Wrong length or a symbol outside the alphabet is still "shaped like ours" — the
  // prefix said so — so report a typo rather than silently falling back to passphrase.
  if (!decoded || decoded.length < KEY_BYTES + CHECK_BYTES) return { kind: "bad-checksum" };

  const key = decoded.slice(0, KEY_BYTES);
  const check = decoded.slice(KEY_BYTES, KEY_BYTES + CHECK_BYTES);
  const expected = await checksumOf(key);
  for (let i = 0; i < CHECK_BYTES; i++) {
    if (check[i] !== expected[i]) return { kind: "bad-checksum" };
  }
  return { kind: "ok", key };
}
