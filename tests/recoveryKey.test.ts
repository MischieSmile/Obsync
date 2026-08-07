import { describe, expect, it } from "vitest";
import {
  RECOVERY_PREFIX,
  formatRecoveryKey,
  looksLikeRecoveryKey,
  parseRecoveryKey,
} from "../src/recoveryKey";
import { generateMasterKey } from "../src/crypto";

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * A recovery key is the vault key itself, written for a human to retype. The checksum
 * is the load-bearing part: without it a single mistyped character produces a
 * different-but-plausible key, and the failure surfaces much later as "decryption
 * failed" — indistinguishable from a corrupted vault.
 */
describe("recovery key encoding", () => {
  it("round-trips the exact key bytes", async () => {
    for (let i = 0; i < 20; i++) {
      const key = generateMasterKey().data;
      const parsed = await parseRecoveryKey(await formatRecoveryKey(key));
      expect(parsed.kind).toBe("ok");
      if (parsed.kind === "ok") expect(sameBytes(parsed.key, key)).toBe(true);
    }
  });

  it("is grouped and prefixed so it can be read off a screen", async () => {
    const formatted = await formatRecoveryKey(generateMasterKey().data);
    expect(formatted.startsWith(`${RECOVERY_PREFIX}-`)).toBe(true);
    for (const group of formatted.split("-").slice(1)) expect(group.length).toBeLessThanOrEqual(5);
    // Crockford base32 only: no confusable I, L, O, U anywhere in the output.
    expect(/[ILOU]/.test(formatted.slice(RECOVERY_PREFIX.length))).toBe(false);
  });

  it("accepts sloppy transcription: lowercase, spaces, missing hyphens", async () => {
    const key = generateMasterKey().data;
    const formatted = await formatRecoveryKey(key);
    for (const variant of [
      formatted.toLowerCase(),
      formatted.replace(/-/g, ""),
      formatted.replace(/-/g, " "),
      `  ${formatted}  `,
    ]) {
      const parsed = await parseRecoveryKey(variant);
      expect(parsed.kind, variant.slice(0, 12)).toBe("ok");
    }
  });

  it("maps the characters people actually confuse", async () => {
    const key = generateMasterKey().data;
    const formatted = await formatRecoveryKey(key);
    // O->0 and I/L->1: a transcription that "corrects" digits back to letters still works.
    const mangled = formatted.replace(/0/g, "O").replace(/1/g, "l");
    const parsed = await parseRecoveryKey(mangled);
    expect(parsed.kind).toBe("ok");
    if (parsed.kind === "ok") expect(sameBytes(parsed.key, key)).toBe(true);
  });

  it("REJECTS a single mistyped character rather than returning a wrong key", async () => {
    const key = generateMasterKey().data;
    const formatted = await formatRecoveryKey(key);

    // Corrupt one payload character to a different valid symbol.
    const chars = [...formatted];
    const at = formatted.length - 8;
    chars[at] = chars[at] === "7" ? "9" : "7";
    const parsed = await parseRecoveryKey(chars.join(""));

    // This is the whole point: a typo must be reported as a typo, not silently
    // decoded into a key that will fail confusingly later.
    expect(parsed.kind).toBe("bad-checksum");
  });

  it("reports truncation as a typo, not as a passphrase", async () => {
    const formatted = await formatRecoveryKey(generateMasterKey().data);
    const parsed = await parseRecoveryKey(formatted.slice(0, formatted.length - 6));
    expect(parsed.kind).toBe("bad-checksum");
  });

  it("treats an ordinary passphrase as not-a-key", async () => {
    for (const input of ["correct horse battery staple", "OBSIDIAN is great", "", "hunter2"]) {
      expect(looksLikeRecoveryKey(input), input).toBe(false);
      expect((await parseRecoveryKey(input)).kind, input).toBe("not-a-key");
    }
  });

  it("recognises its own output by shape", async () => {
    const formatted = await formatRecoveryKey(generateMasterKey().data);
    expect(looksLikeRecoveryKey(formatted)).toBe(true);
    expect(looksLikeRecoveryKey(formatted.toLowerCase())).toBe(true);
  });
});
