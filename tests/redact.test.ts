import { describe, expect, it } from "vitest";
import { describeError, redactDeep, redactString } from "../src/redact";

const TOKEN = "github_pat_11ABCDEFG0abcdefghijklmnop";

describe("redactString", () => {
  it("strips userinfo from a URL", () => {
    expect(redactString(`https://${TOKEN}@github.com/you/vault.git`)).toBe(
      "https://<redacted>@github.com/you/vault.git"
    );
  });

  it("strips userinfo even without knowing the secret", () => {
    // isomorphic-git builds these URLs itself; we may not have the value to match on.
    expect(redactString("clone failed: https://user:hunter2@example.com/x.git")).toBe(
      "clone failed: https://<redacted>@example.com/x.git"
    );
  });

  it("replaces every occurrence of a known secret", () => {
    const text = `sent ${TOKEN} then ${TOKEN} again`;
    const result = redactString(text, [TOKEN]);
    expect(result).not.toContain(TOKEN);
    expect(result).toBe("sent <redacted> then <redacted> again");
  });

  it("catches the percent-encoded form", () => {
    const secret = "tok en/with+chars";
    const encoded = encodeURIComponent(secret);
    expect(redactString(`url?a=${encoded}`, [secret])).not.toContain(encoded);
  });

  it("ignores very short secrets that would match everywhere", () => {
    // An empty or tiny token must not turn the whole message into <redacted> noise.
    expect(redactString("a normal message", ["", "ab"])).toBe("a normal message");
  });

  it("leaves ordinary text alone", () => {
    expect(redactString("Push rejected: not a fast-forward", [TOKEN])).toBe(
      "Push rejected: not a fast-forward"
    );
  });
});

describe("redactDeep", () => {
  it("redacts an Error including its cause chain", () => {
    const inner = new Error(`inner failed for https://${TOKEN}@github.com/x.git`);
    const outer = new Error(`outer wrapping ${TOKEN}`, { cause: inner });

    const result = JSON.stringify(redactDeep(outer, [TOKEN]));

    expect(result).not.toContain(TOKEN);
    expect(result).toContain("<redacted>");
    expect(result).toContain("outer wrapping");
    expect(result).toContain("inner failed");
  });

  it("keeps isomorphic-git's structured error data, redacted", () => {
    const error = Object.assign(new Error("HTTP Error: 401 Unauthorized"), {
      name: "HttpError",
      code: "HttpError",
      data: { statusCode: 401, url: `https://${TOKEN}@github.com/you/v.git` },
    });

    const result = redactDeep(error, [TOKEN]) as Record<string, unknown>;

    expect(result.code).toBe("HttpError");
    expect((result.data as Record<string, unknown>).statusCode).toBe(401);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("redacts credential-named fields whatever they hold", () => {
    const result = redactDeep(
      { authToken: "anything at all", Authorization: "Basic abc", passphrase: "hunter2", note: "keep me" },
      []
    ) as Record<string, unknown>;

    expect(result.authToken).toBe("<redacted>");
    expect(result.Authorization).toBe("<redacted>");
    expect(result.passphrase).toBe("<redacted>");
    expect(result.note).toBe("keep me");
  });

  it("preserves non-string scalars and arrays", () => {
    expect(redactDeep({ n: 42, b: true, z: null, list: ["a", 1] }, [])).toEqual({
      n: 42,
      b: true,
      z: null,
      list: ["a", 1],
    });
  });

  it("truncates rather than recursing forever on a cycle", () => {
    const a: Record<string, unknown> = { name: "a" };
    a.self = a;
    expect(() => JSON.stringify(redactDeep(a, []))).not.toThrow();
  });
});

describe("describeError", () => {
  it("produces a one-line redacted message for a Notice", () => {
    const error = new Error(`fetch https://${TOKEN}@github.com/you/v.git failed`);
    const message = describeError(error, [TOKEN]);
    expect(message).not.toContain(TOKEN);
    expect(message).toBe("fetch https://<redacted>@github.com/you/v.git failed");
  });

  it("handles a thrown non-Error", () => {
    expect(describeError("plain string failure", [TOKEN])).toBe("plain string failure");
  });
});
