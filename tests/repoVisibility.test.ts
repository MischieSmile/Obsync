import { describe, expect, it, vi } from "vitest";
import { fetchRepoVisibility, parseGitHubRepo } from "../src/repoVisibility";

/**
 * Filenames are plaintext and mirrored 1:1, so a PUBLIC repo publishes every note title
 * and folder name. Contents stay encrypted, so this is a metadata leak worth a warning
 * rather than something to forbid.
 *
 * The load-bearing property here is not detection, it is FAILING OPEN. A correctly
 * scoped fine-grained PAT with Contents: Read and write may be unable to read repository
 * metadata at all, and a warning system that broke sync for those users would be far
 * worse than the leak it guards against. So "public" must be a positive fact from the
 * API and never an inference from a failure.
 */
const ok = (body: unknown) => ({ status: 200, json: body }) as never;

describe("parseGitHubRepo", () => {
  it("accepts the URL shapes the README tells people to paste", () => {
    for (const url of [
      "https://github.com/alice/vault.git",
      "https://github.com/alice/vault",
      "https://github.com/alice/vault/",
      "  https://github.com/alice/vault.git  ",
    ]) {
      expect(parseGitHubRepo(url), url).toEqual({ owner: "alice", repo: "vault" });
    }
  });

  it("is not fooled by userinfo in the URL", () => {
    // https://<token>@github.com/... must still resolve to github.com, not be read as
    // some other host, and must not carry the token into the parsed ref.
    expect(parseGitHubRepo("https://ghp_secret@github.com/alice/vault.git")).toEqual({
      owner: "alice",
      repo: "vault",
    });
  });

  it("returns null for anything that is not a github.com repo URL", () => {
    for (const url of [
      "https://gitlab.com/alice/vault.git",
      "https://git.example.com/alice/vault.git", // self-hosted Gitea/Forgejo
      "https://github.example.com/alice/vault.git", // enterprise, different API
      "http://github.com/alice/vault.git", // not https
      "https://github.com/alice", // no repo
      "https://github.com/alice/vault/extra",
      "not a url",
      "",
    ]) {
      expect(parseGitHubRepo(url), url).toBeNull();
    }
  });
});

describe("fetchRepoVisibility", () => {
  it("reports public when GitHub says the repo is not private", async () => {
    const request = vi.fn(async () => ok({ private: false }));
    expect(await fetchRepoVisibility("https://github.com/a/b.git", "tok", request)).toBe("public");
  });

  it("reports private when GitHub says so", async () => {
    const request = vi.fn(async () => ok({ private: true }));
    expect(await fetchRepoVisibility("https://github.com/a/b.git", "tok", request)).toBe("private");
  });

  it("treats an enterprise 'internal' repo as not public", async () => {
    // Internal is visible org-wide, not to the world. Warning about it would be wrong.
    const request = vi.fn(async () => ok({ visibility: "internal" }));
    expect(await fetchRepoVisibility("https://github.com/a/b.git", "tok", request)).toBe("private");
  });

  it("sends the token as a bearer credential and asks for the REST API", async () => {
    const seen: unknown[] = [];
    const request = vi.fn(async (param: unknown) => {
      seen.push(param);
      return ok({ private: true });
    });
    await fetchRepoVisibility("https://github.com/alice/vault.git", "tok", request);

    const sent = seen[0] as {
      url: string;
      headers: Record<string, string>;
      throw: boolean;
    };
    expect(sent.url).toBe("https://api.github.com/repos/alice/vault");
    expect(sent.headers.authorization).toBe("Bearer tok");
    // throw:false for the same reason as every other call: a 4xx must be a status we
    // can read as "unknown", not an exception that hides it.
    expect(sent.throw).toBe(false);
  });

  it("FAILS OPEN on every status that is not 200", async () => {
    // 403 in particular: a Contents-only token can push but cannot read repo metadata.
    // Breaking that user's sync to warn them about a leak would be the worse bug.
    for (const status of [301, 401, 403, 404, 429, 500, 502]) {
      const request = vi.fn(async () => ({ status, json: { private: false } }) as never);
      expect(await fetchRepoVisibility("https://github.com/a/b.git", "tok", request), String(status)).toBe(
        "unknown"
      );
    }
  });

  it("FAILS OPEN when the request throws — offline, DNS, timeout", async () => {
    const request = vi.fn(async () => {
      throw new Error("net::ERR_NAME_NOT_RESOLVED");
    });
    expect(await fetchRepoVisibility("https://github.com/a/b.git", "tok", request)).toBe("unknown");
  });

  it("FAILS OPEN on a response body it does not recognise", async () => {
    for (const body of [null, {}, { private: "no" }, { visibility: "something-new" }]) {
      const request = vi.fn(async () => ok(body));
      expect(await fetchRepoVisibility("https://github.com/a/b.git", "tok", request)).toBe("unknown");
    }
  });

  it("never calls the API for a non-GitHub remote", async () => {
    // Gitea and Forgejo are documented as untested; probing them with GitHub's API
    // shape would be a guess, and a wrong guess here warns about the wrong thing.
    const request = vi.fn(async () => ok({ private: false }));
    expect(await fetchRepoVisibility("https://git.example.com/a/b.git", "tok", request)).toBe("unknown");
    expect(request).not.toHaveBeenCalled();
  });

  it("FAILS OPEN rather than hanging a sync when the API does not answer", async () => {
    const request = vi.fn(() => new Promise<never>(() => {})); // never settles
    expect(await fetchRepoVisibility("https://github.com/a/b.git", "tok", request, 20)).toBe("unknown");
  });
});
