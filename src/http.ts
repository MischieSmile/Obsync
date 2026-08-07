import { requestUrl, type RequestUrlParam, type RequestUrlResponse } from "obsidian";
import type { HttpClient, GitHttpRequest, GitHttpResponse } from "isomorphic-git";

/**
 * isomorphic-git HTTP client backed by Obsidian's requestUrl.
 *
 * `isomorphic-git/http/web` uses the browser fetch API. Obsidian's renderer is a
 * browser context with web security enabled, and GitHub's git endpoints send no
 * CORS headers, so every request fails with `TypeError: Failed to fetch` before it
 * leaves the app. That is true on DESKTOP as much as on mobile — CLAUDE.md originally
 * recorded it as a mobile-only risk, which was wrong.
 *
 * requestUrl performs the request outside the renderer's CORS enforcement and exists
 * on both desktop and mobile, so this one client covers both.
 */

type RequestFn = (param: RequestUrlParam) => Promise<RequestUrlResponse>;

/** Collect isomorphic-git's chunked request body into a single buffer. */
async function collectBody(body: GitHttpRequest["body"]): Promise<ArrayBuffer | undefined> {
  if (!body) return undefined;

  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  if (total === 0) return undefined;

  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined.buffer;
}

/** isomorphic-git looks up header names in lower case. */
function normaliseHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) out[key.toLowerCase()] = value;
  return out;
}

export function createObsidianHttp(request: RequestFn = requestUrl): HttpClient {
  return {
    async request({ url, method = "GET", headers, body }: GitHttpRequest): Promise<GitHttpResponse> {
      const payload = await collectBody(body);
      const sent = normaliseHeaders(headers);

      const response = await request({
        url,
        method,
        headers: sent,
        ...(payload ? { body: payload } : {}),
        // requestUrl throws on 4xx by default. isomorphic-git needs to SEE the status:
        // it retries 401 with credentials, and our explainRemoteError turns 401/403/404
        // into advice. Throwing here would collapse all of that into one opaque error.
        throw: false,
        // Obsidian wants the content type separately as well as in the headers.
        ...(sent["content-type"] ? { contentType: sent["content-type"] } : {}),
      });

      return {
        url,
        method,
        statusCode: response.status,
        statusMessage: String(response.status),
        headers: normaliseHeaders(response.headers),
        body: toAsyncIterator(new Uint8Array(response.arrayBuffer)),
      };
    },
  };
}

async function* toAsyncIterator(data: Uint8Array): AsyncIterableIterator<Uint8Array> {
  yield data;
}
