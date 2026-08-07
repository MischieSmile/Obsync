/**
 * Strip credentials out of anything before it is shown, logged or pasted.
 *
 * This is not cosmetic. isomorphic-git builds request URLs containing the auth token
 * and quotes them back in error messages, so an unredacted `e.message` in a Notice or
 * a console.error leaks the PAT — exactly what the security rules forbid.
 */

const REDACTED = "<redacted>";

/** https://user:pass@host/... -> https://<redacted>@host/... */
const URL_USERINFO = /(\bhttps?:\/\/)[^/\s@]+@/gi;

function escapeForRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Remove URL userinfo and every occurrence of each secret. Secrets are also matched
 * percent-encoded, since they pass through URL building on the way to an error.
 */
export function redactString(text: string, secrets: readonly string[] = []): string {
  let result = text.replace(URL_USERINFO, `$1${REDACTED}@`);

  for (const secret of secrets) {
    // Very short values would match everywhere and turn the output to noise.
    if (!secret || secret.length < 6) continue;
    for (const form of new Set([secret, encodeURIComponent(secret)])) {
      result = result.replace(new RegExp(escapeForRegExp(form), "g"), REDACTED);
    }
  }
  return result;
}

/**
 * A JSON-safe, fully redacted view of a value — including Error name/message/code and
 * any `cause` chain. Used by the live-remote script, whose output is meant to be
 * pasted into a chat, so it MUST be safe to paste.
 */
export function redactDeep(value: unknown, secrets: readonly string[] = [], depth = 0): unknown {
  if (depth > 6) return "<truncated>";

  if (typeof value === "string") return redactString(value, secrets);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, secrets, depth + 1));

  if (value instanceof Error) {
    const error = value as Error & { code?: unknown; data?: unknown; cause?: unknown };
    const out: Record<string, unknown> = {
      name: error.name,
      message: redactString(error.message ?? "", secrets),
    };
    if (error.code !== undefined) out.code = redactDeep(error.code, secrets, depth + 1);
    if (error.data !== undefined) out.data = redactDeep(error.data, secrets, depth + 1);
    if (error.cause !== undefined) out.cause = redactDeep(error.cause, secrets, depth + 1);
    return out;
  }

  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    // Never print a field that is a credential by name, whatever it holds.
    out[key] = /token|password|passphrase|secret|authorization/i.test(key)
      ? REDACTED
      : redactDeep(item, secrets, depth + 1);
  }
  return out;
}

/** One-line, redacted description of an error for a Notice. */
export function describeError(e: unknown, secrets: readonly string[] = []): string {
  const message = e instanceof Error ? e.message : String(e);
  return redactString(message, secrets);
}
