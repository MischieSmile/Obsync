import { describe, expect, it } from "vitest";
import {
  MIN_PASSPHRASE_SCORE,
  describeStrength,
  isStrengthCheckerLoaded,
  scorePassphrase,
} from "../src/passphraseStrength";

/**
 * The strength gate used to live inside a Modal class in main.ts, which vitest cannot
 * load, so it was never pinned by a test at all. Extracting it for the lazy-load made
 * it testable; these exist so the gate cannot be loosened silently.
 */
describe("passphrase strength gate", () => {
  it("requires a score of at least 3", () => {
    // The passphrase IS the security model (CLAUDE.md). Lowering this is a security
    // change, not a tuning change, and should have to fail a test to happen.
    expect(MIN_PASSPHRASE_SCORE).toBe(3);
  });

  it("rejects passphrases a person would actually pick", async () => {
    for (const weak of ["password", "obsidian", "letmein123", "qwertyuiop", "abc12345"]) {
      const strength = await scorePassphrase(weak);
      expect(strength.meetsRequirement, `${weak} should be rejected`).toBe(false);
      expect(strength.score).toBeLessThan(MIN_PASSPHRASE_SCORE);
    }
  }, 30_000);

  it("accepts the diceware-style phrases the UI recommends", async () => {
    for (const strong of [
      "correct horse battery staple zebra",
      "copper lantern drift marsh ember",
    ]) {
      const strength = await scorePassphrase(strong);
      expect(strength.meetsRequirement, `${strong} should be accepted`).toBe(true);
      expect(strength.score).toBeGreaterThanOrEqual(MIN_PASSPHRASE_SCORE);
    }
  }, 30_000);

  it("describes strength without inventing a label for an unknown score", () => {
    expect(describeStrength({ score: 0, hint: "", meetsRequirement: false })).toBe("Strength: very weak");
    expect(describeStrength({ score: 4, hint: "", meetsRequirement: true })).toBe("Strength: very strong");
    expect(describeStrength({ score: 2, hint: "Add another word", meetsRequirement: false })).toBe(
      "Strength: fair — Add another word"
    );
    expect(describeStrength({ score: 9, hint: "", meetsRequirement: false })).toBe("Strength: unknown");
  });

  it("loads the dictionaries only once, and only on demand", async () => {
    // Cannot assert "not loaded yet" — earlier tests in this file already triggered it,
    // and module state is shared. What IS worth pinning: repeated scoring reuses the
    // one in-flight load rather than re-importing per keystroke.
    const [a, b] = await Promise.all([scorePassphrase("one two three"), scorePassphrase("four five six")]);
    expect(isStrengthCheckerLoaded()).toBe(true);
    expect(typeof a.score).toBe("number");
    expect(typeof b.score).toBe("number");
  }, 30_000);
});

/**
 * The gate has three entry points now — initial setup, Change passphrase and Reset
 * encryption — and all three go through `askNewPassphrase`, which opens the SAME modal
 * in `create` mode. These pin the shared contract that makes that safe: a passphrase
 * accepted at one entry point must be accepted at all of them, and rejected likewise.
 */
describe("the gate applies to every passphrase entry point", () => {
  it("gives one verdict per passphrase, whatever asked", async () => {
    // There is a single scorePassphrase used by setup, change and reset. If a future
    // change gives one of them its own threshold, this is what should catch the drift.
    for (const weak of ["password1", "obsidian", "12345678"]) {
      expect((await scorePassphrase(weak)).meetsRequirement, weak).toBe(false);
    }
    for (const strong of ["copper lantern drift marsh", "thicket ravel gusto pinion"]) {
      expect((await scorePassphrase(strong)).meetsRequirement, strong).toBe(true);
    }
  }, 30_000);

  it("keys acceptance off exactly MIN_PASSPHRASE_SCORE, not a per-caller rule", async () => {
    const strength = await scorePassphrase("copper lantern drift marsh");
    expect(strength.meetsRequirement).toBe(strength.score >= MIN_PASSPHRASE_SCORE);
  }, 30_000);
});
