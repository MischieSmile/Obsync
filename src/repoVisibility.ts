import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import { DEFAULT_REQUEST_TIMEOUT_MS, withTimeout } from "./http";

/**
 * Is the vault's remote repository publicly readable?
 *
 * ## Why this exists
 *
 * Filenames are **plaintext and mirrored 1:1** — `Notes/Ideas.md` becomes
 * `Notes/Ideas.md.gpg` — which is a documented v1 limitation and fine for a private
 * repo. In a PUBLIC repo it means the entire note tree is world-readable: every title,
 * every folder name, and the shape of how someone organises their thinking. The note
 * CONTENTS stay encrypted, so this is a metadata leak rather than a breach, but it is
 * exactly the kind of thing a user discovers far too late.
 *
 * The README says to create a private repository. It never said what happens if you do
 * not, and nothing checked — even though GitHub reports the answer for free.
 *
 * ## Fail open, always
 *
 * Every failure resolves to `"unknown"`, and `"unknown"` never warns and never blocks.
 * That is not laziness, it is the only safe default: a correctly scoped fine-grained
 * PAT with **Contents: Read and write** and nothing else may be unable to read
 * repository metadata at all, and a warning system that broke sync for those users
 * would be far worse than the leak it is guarding against. Same for a non-GitHub host,
 * an offline device, a rate limit, or a response we do not recognise.
 *
 * So a `"public"` answer is a positive fact obtained from the API, never an inference
 * from the absence of one.
 */
export type RepoVisibility = "public" | "private" | "unknown";

type RequestFn = (param: RequestUrlParam) => Promise<RequestUrlResponse>;

export interface GitHubRepoRef {
  owner: string;
  repo: string;
}

/**
 * Pull `owner/repo` out of an HTTPS GitHub remote.
 *
 * Deliberately github.com only. GitHub Enterprise, Gitea and Forgejo have different API
 * shapes (and Gitea/Forgejo are untested against this plugin at all), so anything else
 * returns null and the caller falls through to `"unknown"` — no warning, no block.
 */
export function parseGitHubRepo(repoUrl: string): GitHubRepoRef | null {
  if (!repoUrl) return null;
  let url: URL;
  try {
    url = new URL(repoUrl.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  // Hostname only: userinfo (https://token@github.com/...) must not fool the check.
  if (url.hostname !== "github.com" && url.hostname !== "www.github.com") return null;

  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/i, "");
  if (!owner || !repo) return null;
  return { owner, repo };
}

/**
 * Ask GitHub whether the repo is public. Never throws; never blocks.
 *
 * Uses the REST endpoint whose 404 is the honest "you cannot see this repository"
 * signal — the same fact `explainRemoteError` reasons about, since git's own 403 is
 * returned even for reads and cannot be trusted to mean what it says.
 */
export async function fetchRepoVisibility(
  repoUrl: string,
  token: string,
  request: RequestFn,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
): Promise<RepoVisibility> {
  const ref = parseGitHubRepo(repoUrl);
  if (!ref) return "unknown";

  try {
    const response = await withTimeout(
      request({
        url: `https://api.github.com/repos/${encodeURIComponent(ref.owner)}/${encodeURIComponent(ref.repo)}`,
        method: "GET",
        headers: {
          accept: "application/vnd.github+json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        // Same reason as every other call in this plugin: a thrown 4xx would collapse
        // "cannot see it" into an opaque error, and here it must simply mean "unknown".
        throw: false,
      }),
      timeoutMs,
      // requestUrl cannot be aborted, so this only stops US waiting — but that is the
      // whole requirement: an advisory check must never be what stalls a sync cycle.
      () => "Repository visibility check timed out"
    );

    if (response.status !== 200) return "unknown";

    const body = response.json as { private?: unknown; visibility?: unknown } | null;
    if (!body) return "unknown";
    // `private` is the authoritative boolean. `visibility` additionally distinguishes
    // "internal" on enterprise accounts, which is NOT public and must not warn.
    if (typeof body.private === "boolean") return body.private ? "private" : "public";
    if (body.visibility === "public") return "public";
    if (body.visibility === "private" || body.visibility === "internal") return "private";
    return "unknown";
  } catch {
    // Offline, DNS failure, timeout, malformed JSON — all just "we do not know".
    return "unknown";
  }
}
