import { describe, expect, it, vi } from "vitest";
import { createObsidianHttp } from "../src/http";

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
