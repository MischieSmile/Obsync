/**
 * Passphrase strength gate, and the lazy loading of zxcvbn behind it.
 *
 * **Why this module exists at all.** zxcvbn's dictionaries are the single largest thing
 * in the plugin — `frequency_lists.js` alone measured 774.5 KB, 40.8 % of the bundle —
 * and they are needed ONLY when someone is choosing a new passphrase. Unlocking an
 * existing vault never scores anything. Importing zxcvbn at the top of `main.ts` meant
 * every launch, on every device, paid to construct that dictionary object before the
 * plugin could do anything.
 *
 * **Why a dynamic import and not code splitting.** An Obsidian plugin is installed as
 * exactly three files — `main.js`, `manifest.json`, `styles.css`. The community
 * installer fetches nothing else, so a second chunk emitted by esbuild's splitting
 * would simply be absent on a real install, and a runtime `import()` of a relative path
 * resolves against the app origin rather than the plugin folder. Shipping the
 * dictionary as a separate asset read through the vault adapter fails for the same
 * installer reason. So the bytes must stay inside `main.js`.
 *
 * What a dynamic `import()` still buys, and it is the part that matters: esbuild wraps
 * each module in a lazily-invoked factory, so the dictionary is only *constructed* when
 * this module first needs it. The bundle is the same size; the launch cost is not.
 *
 * Splitting it out also makes the gate testable — it used to live inside a Modal class
 * in `main.ts`, which vitest cannot load.
 */

/** The score a NEW passphrase must reach. The passphrase IS the security model. */
export const MIN_PASSPHRASE_SCORE = 3;

export interface PassphraseStrength {
  /** zxcvbn's 0-4 score. */
  score: number;
  /** Short human-facing hint, already collapsed from zxcvbn's feedback shape. */
  hint: string;
  meetsRequirement: boolean;
}

type Zxcvbn = (password: string) => { score: number; feedback: { warning: string; suggestions: string[] } };

let pending: Promise<Zxcvbn> | null = null;

/** Load once, then reuse. Concurrent callers share the same in-flight import. */
function loadZxcvbn(): Promise<Zxcvbn> {
  if (!pending) {
    pending = import("zxcvbn").then((m) => (m.default ?? m) as unknown as Zxcvbn);
  }
  return pending;
}

/** True once the dictionaries are in memory. Exposed for tests and diagnostics. */
export function isStrengthCheckerLoaded(): boolean {
  return pending !== null;
}

const LABELS = ["very weak", "weak", "fair", "strong", "very strong"];

export async function scorePassphrase(value: string): Promise<PassphraseStrength> {
  const zxcvbn = await loadZxcvbn();
  const { score, feedback } = zxcvbn(value);
  return {
    score,
    hint: feedback?.warning || feedback?.suggestions?.[0] || "",
    meetsRequirement: score >= MIN_PASSPHRASE_SCORE,
  };
}

/** "Strength: fair — Add another word or two." for the modal's live feedback line. */
export function describeStrength(strength: PassphraseStrength): string {
  const label = LABELS[strength.score] ?? "unknown";
  return `Strength: ${label}${strength.hint ? ` — ${strength.hint}` : ""}`;
}
