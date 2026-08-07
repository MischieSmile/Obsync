import { requestUrl, type RequestUrlParam, type RequestUrlResponse } from "obsidian";
import type { HttpClient, GitHttpRequest, GitHttpResponse } from "isomorphic-git";
import { redactString } from "./redact";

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

/**
 * How long to wait for one git HTTP request before giving up.
 *
 * This exists because of a real mobile failure mode: Android suspends the WebView when
 * the screen goes off, and a request in flight at that moment can be left waiting on a
 * socket the OS has already torn down. Without a bound, `await requestUrl(...)` never
 * settles, the sync cycle never returns, and the engine's mutex is held forever.
 *
 * **requestUrl exposes no abort/cancel** — there is no signal parameter and no returned
 * handle — so this cannot cancel the underlying request. It only stops US waiting: the
 * request continues in the background and its result is discarded. That is acceptable
 * because git requests are idempotent reads or a push that either lands or does not,
 * and the next cycle re-derives everything from the remote's actual state.
 *
 * Note timers are frozen while the WebView is suspended, so this deliberately does NOT
 * fire during a suspend — it fires shortly after resume, which is exactly when we want
 * to find out that the connection died.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

export class RequestTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestTimeoutError";
  }
}

/**
 * Delay before the single retry of a connection-level failure.
 *
 * The first request after an idle gap can fail with `UnknownHostException` while the
 * device shell resolves the same host fine — the private-DNS (DoT) resolver
 * re-establishing. Without a retry, recovery waits for the next trigger, i.e. up to the
 * 5-minute safety interval, for a fault that often clears in seconds.
 *
 * **3 s, not 1 s, and measured:** on the 2026-08-07 device session this transient
 * occurred FOUR times, and one instance took ~10 s across both attempts — the 1 s pause
 * was simply too short for the resolver to come back, so the retry was wasted.
 *
 * Still exactly ONE retry. A longer ladder would widen the window in which a cycle
 * merely looks hung, which is the very thing DEFAULT_REQUEST_TIMEOUT_MS exists to
 * bound, and the safety interval is already the backstop for long-tail failures.
 */
export const DEFAULT_RETRY_DELAY_MS = 3_000;

/**
 * Transport-level failures worth one retry: name resolution and connection setup.
 *
 * A RequestTimeoutError is deliberately NOT here. It is already the slow path (60 s by
 * default), and retrying would double the window during which a cycle looks hung —
 * exactly the behaviour the timeout exists to bound.
 */
const CONNECTION_LEVEL = /UnknownHostException|Unable to resolve host|ERR_NAME_NOT_RESOLVED|Failed to fetch|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|net::ERR_/i;

function isConnectionLevelFailure(e: unknown): boolean {
  if (e instanceof RequestTimeoutError) return false;
  return CONNECTION_LEVEL.test(String((e as Error)?.message ?? e));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Reject if `promise` has not settled within `ms`. A non-positive timeout disables the
 * bound entirely, which is what the tests and the Node live-remote script use.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, describe: () => string): Promise<T> {
  if (!(ms > 0)) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new RequestTimeoutError(describe())), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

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

export interface ObsidianHttpOptions {
  timeoutMs?: number;
  /** Delay before the single connection-level retry. See RETRYABLE below. */
  retryDelayMs?: number;
}

export function createObsidianHttp(
  request: RequestFn = requestUrl,
  { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, retryDelayMs = DEFAULT_RETRY_DELAY_MS }: ObsidianHttpOptions = {}
): HttpClient {
  return {
    async request({ url, method = "GET", headers, body }: GitHttpRequest): Promise<GitHttpResponse> {
      const payload = await collectBody(body);
      const sent = normaliseHeaders(headers);

      const send = () =>
        withTimeout(
          request({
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
          }),
          timeoutMs,
          // redactString strips https://user:pass@ userinfo even with no secrets list.
          // The token must never reach an error message; see src/redact.ts.
          () => `Request timed out after ${timeoutMs} ms: ${method} ${redactString(url)}`
        );

      let response: RequestUrlResponse;
      try {
        response = await send();
      } catch (e) {
        // Retry exactly once, and ONLY for requests that are idempotent by
        // construction: those with no body, i.e. ref discovery and plain GETs.
        // Anything carrying a body (upload-pack negotiation, receive-pack push) is
        // never retried here, so a push can never be duplicated.
        //
        // Scoping on "no body" rather than "first request of the cycle" is deliberate:
        // it gives the same safety property without http.ts needing to know anything
        // about cycle structure. See CLAUDE.md.
        //
        // Note `throw: false` means an HTTP status never lands here, so 401/403/404
        // are structurally excluded from retrying — not merely filtered out.
        if (payload || !isConnectionLevelFailure(e)) throw e;
        await sleep(retryDelayMs);
        response = await send();
      }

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
