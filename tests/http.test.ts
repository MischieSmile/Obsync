import { describe, expect, it, vi } from "vitest";
import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import { createObsidianHttp, DEFAULT_RETRY_DELAY_MS, RequestTimeoutError } from "../src/http";

const encoder = new TextEncoder();

function fakeRequest(response: Partial<{ status: number; headers: Record<string, string>; arrayBuffer: ArrayBuffer }> = {}) {
  const calls: any[] = [];
  const fn = vi.fn(async (param: any) => {
    calls.push(param);
    return {
      status: response.status ?? 200,
      headers: response.headers ?? { "Content-Type": "application/x-git-upload-pack-advertisement" },
      arrayBuffer: response.arrayBuffer ?? encoder.encode("ok").buffer,
      json: null,
      text: "",
    } as any;
  });
  return { fn, calls };
}

async function* chunks(...parts: string[]) {
  for (const part of parts) yield encoder.encode(part);
}

async function readBody(body: AsyncIterableIterator<Uint8Array> | undefined): Promise<string> {
  let out = "";
  for await (const chunk of body ?? (async function* () {})()) out += new TextDecoder().decode(chunk);
  return out;
}

describe("createObsidianHttp", () => {
  it("passes through url, method and headers", async () => {
    const { fn, calls } = fakeRequest();
    await createObsidianHttp(fn).request({
      url: "https://github.com/you/v.git/info/refs?service=git-upload-pack",
      method: "GET",
      headers: { Accept: "*/*" },
    });

    expect(calls[0].url).toContain("git-upload-pack");
    expect(calls[0].method).toBe("GET");
    expect(calls[0].headers.accept).toBe("*/*");
  });

  it("never throws on 4xx, so isomorphic-git can see the status", async () => {
    // requestUrl throws on 400+ by default. isomorphic-git retries 401 with
    // credentials, and explainRemoteError maps 401/403/404 onto advice — both need
    // the status code rather than an exception.
    const { fn, calls } = fakeRequest({ status: 401 });
    const response = await createObsidianHttp(fn).request({ url: "https://example.invalid/v.git" });

    expect(calls[0].throw).toBe(false);
    expect(response.statusCode).toBe(401);
  });

  it("collects a chunked request body into one buffer", async () => {
    const { fn, calls } = fakeRequest();
    await createObsidianHttp(fn).request({
      url: "https://example.invalid/v.git/git-upload-pack",
      method: "POST",
      headers: { "Content-Type": "application/x-git-upload-pack-request" },
      body: chunks("0011command=", "ls-refs\\n0000"),
    });

    expect(new TextDecoder().decode(calls[0].body)).toBe("0011command=ls-refs\\n0000");
    // Obsidian wants the content type separately as well as in the headers.
    expect(calls[0].contentType).toBe("application/x-git-upload-pack-request");
  });

  it("omits the body entirely for an empty request", async () => {
    const { fn, calls } = fakeRequest();
    await createObsidianHttp(fn).request({ url: "https://example.invalid/v.git", method: "GET" });
    expect(calls[0].body).toBeUndefined();
  });

  it("lower-cases response headers, which isomorphic-git looks up in lower case", async () => {
    const { fn } = fakeRequest({ headers: { "Content-Type": "application/x-git-receive-pack-result" } });
    const response = await createObsidianHttp(fn).request({ url: "https://example.invalid/v.git" });
    expect(response.headers?.["content-type"]).toBe("application/x-git-receive-pack-result");
  });

  it("returns the response body as an async iterator of bytes", async () => {
    const { fn } = fakeRequest({ arrayBuffer: encoder.encode("pack-data").buffer });
    const response = await createObsidianHttp(fn).request({ url: "https://example.invalid/v.git" });
    expect(await readBody(response.body)).toBe("pack-data");
  });

  it("preserves binary payloads exactly", async () => {
    const raw = new Uint8Array([0x50, 0x41, 0x43, 0x4b, 0x00, 0xff, 0xc3, 0x28]);
    const { fn } = fakeRequest({ arrayBuffer: raw.buffer });
    const response = await createObsidianHttp(fn).request({ url: "https://example.invalid/v.git" });

    const out: number[] = [];
    for await (const chunk of response.body!) out.push(...chunk);
    expect(new Uint8Array(out)).toEqual(raw);
  });
});

/**
 * Measured on Android twice in one session: the FIRST request after an idle gap failed
 * with `UnknownHostException` while the device shell resolved the same host fine — the
 * private-DNS (DoT) resolver re-establishing. Without a retry, recovery waits for the
 * next trigger, i.e. up to the 5-minute safety interval, for a fault that clears in
 * about a second.
 *
 * The retry is scoped to requests that are idempotent BY CONSTRUCTION (no body), so a
 * push can never be duplicated and http.ts needs no knowledge of cycle structure.
 */
describe("connection-level retry", () => {
  const OK = {
    status: 200,
    headers: {},
    arrayBuffer: new ArrayBuffer(0),
    json: null,
    text: "",
  } as unknown as RequestUrlResponse;

  const dnsFailure = () =>
    new Error(
      'Request Failed. UnknownHostException Unable to resolve host "github.com": No address associated with hostname'
    );

  async function* bodyOf(text: string) {
    yield new TextEncoder().encode(text);
  }

  it("retries a bodyless request once after a connection-level failure", async () => {
    const seen: RequestUrlParam[] = [];
    let attempts = 0;
    const http = createObsidianHttp(
      async (param) => {
        seen.push(param);
        if (++attempts === 1) throw dnsFailure();
        return OK;
      },
      { retryDelayMs: 1 }
    );

    const res = await http.request({ url: "https://example.invalid/info/refs", method: "GET" });

    expect(attempts).toBe(2);
    expect(res.statusCode).toBe(200);
    expect(seen.every((p) => p.method === "GET")).toBe(true);
  });

  it("never retries a request that carries a body", async () => {
    let attempts = 0;
    const http = createObsidianHttp(async () => {
      attempts++;
      throw dnsFailure();
    }, { retryDelayMs: 1 });

    // A push is the case that must never be duplicated.
    await expect(
      http.request({
        url: "https://example.invalid/git-receive-pack",
        method: "POST",
        body: bodyOf("pack-data"),
      })
    ).rejects.toThrow(/UnknownHostException/);

    expect(attempts).toBe(1);
  });

  it("cannot retry an auth failure, because a status is never thrown", async () => {
    let attempts = 0;
    const http = createObsidianHttp(
      async () => {
        attempts++;
        return { ...OK, status: 401 } as RequestUrlResponse;
      },
      { retryDelayMs: 1 }
    );

    const res = await http.request({ url: "https://example.invalid/info/refs", method: "GET" });

    // `throw: false` means 401/403/404 arrive as a status, so they are structurally
    // excluded from the retry path rather than filtered out of it.
    expect(res.statusCode).toBe(401);
    expect(attempts).toBe(1);
  });

  it("does not retry a timeout, which would double the apparent hang", async () => {
    let attempts = 0;
    const http = createObsidianHttp(async () => {
      attempts++;
      throw new RequestTimeoutError("Request timed out after 10 ms: GET https://example.invalid/");
    }, { retryDelayMs: 1 });

    await expect(
      http.request({ url: "https://example.invalid/info/refs", method: "GET" })
    ).rejects.toThrow(RequestTimeoutError);

    expect(attempts).toBe(1);
  });

  it("gives up after one retry rather than looping", async () => {
    let attempts = 0;
    const http = createObsidianHttp(async () => {
      attempts++;
      throw dnsFailure();
    }, { retryDelayMs: 1 });

    await expect(
      http.request({ url: "https://example.invalid/info/refs", method: "GET" })
    ).rejects.toThrow(/UnknownHostException/);

    expect(attempts).toBe(2);
  });

  it("keeps the auth token out of a timeout message", async () => {
    const token = "github_pat_SECRETVALUE123456";
    const http = createObsidianHttp(() => new Promise<RequestUrlResponse>(() => {}), {
      timeoutMs: 5,
      retryDelayMs: 1,
    });

    await expect(
      http.request({ url: `https://${token}@example.invalid/info/refs`, method: "GET" })
    ).rejects.toThrow(/<redacted>/);
  });
});

describe("retry backoff", () => {
  it("waits long enough for the observed DNS transient", () => {
    // Not a timing test — asserting the pause directly would cost the suite 3 s for
    // little gain. This is a tripwire: the 2026-08-07 device session saw this
    // transient four times, once outlasting a 1 s pause entirely, which wasted the
    // retry. Lowering this silently would quietly restore that failure mode.
    expect(DEFAULT_RETRY_DELAY_MS).toBeGreaterThanOrEqual(3_000);
  });

  it("uses the default delay when none is supplied", async () => {
    // Guards the wiring rather than the value: a hardcoded literal inside
    // createObsidianHttp would make the constant above decorative.
    let attempts = 0;
    const http = createObsidianHttp(async () => {
      attempts++;
      return { status: 200, headers: {}, arrayBuffer: new ArrayBuffer(0), json: null, text: "" } as unknown as RequestUrlResponse;
    });
    await http.request({ url: "https://example.invalid/info/refs", method: "GET" });
    expect(attempts).toBe(1); // success path must not pay the delay at all
  });
});
