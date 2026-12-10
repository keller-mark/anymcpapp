/**
 * Server commands for the npx server, and `fetchProxy()`, a command that fetches URLs for a view.
 *
 * A view's CSP only lets it fetch from the origins its widget declares. With the opt-in
 * `commands: { [FETCH_COMMAND]: fetchProxy() }`, a widget can instead ask the server to fetch:
 *
 *   const [{ results }, buffers] = await experimental.invoke("anymcpapp_fetch", {
 *     requests: [{ url: "https://host/data.zarr/.zattrs" }, { url, offset: 0, length: 1024 }],
 *   });
 *   // results[i] = { status, error?, retry? }; buffers[i] = the body (empty unless 2xx)
 *
 * Each request is a GET with no headers but `Range`, no cookies or credentials. A call is one
 * function invocation, so it spends that invocation's budget: at most `maxRequests` subrequests
 * (redirects count) and `maxBytes` of bodies. Requests over budget come back as
 * `{ status: 0, retry: true }`: send them again in a later call.
 *
 * The Python server answers the same command when a widget class defines it as an
 * `@anywidget.experimental.command` (see the Vitessce example).
 */
import type { McpRequestContext } from "@modelcontextprotocol/server";

/** Name of the fetch command (`experimental.invoke(FETCH_COMMAND, ...)`). */
export const FETCH_COMMAND = "anymcpapp_fetch";

export interface ServerCommandContext {
  /** The widget whose view invoked the command. */
  widget: string;
  /** Its instance id, as the view reports it (not verified: stateless servers don't know it). */
  instance?: string;
  /** The HTTP request, when the server is reached over HTTP. */
  request?: McpRequestContext;
}

/**
 * A command the npx server runs for `experimental.invoke(name, msg, { buffers })`: returns the
 * response (JSON) and, optionally, binary parts. Throwing makes the view's `invoke` reject.
 */
export type ServerCommand = (
  msg: unknown,
  buffers: Uint8Array[],
  ctx: ServerCommandContext,
) => Promise<[unknown, Uint8Array[]?]> | [unknown, Uint8Array[]?];

export interface FetchRequest {
  url: string;
  /** Byte range `[offset, offset + length)`; omit both for the whole body. */
  offset?: number;
  length?: number;
  /** The last `suffixLength` bytes (instead of `offset` / `length`). */
  suffixLength?: number;
}

export interface FetchResult {
  /** HTTP status of the final response; 0 when no response was used (see `error`). */
  status: number;
  error?: string;
  /** Over this call's budget: not fetched (or not returned). Send it again in a later call. */
  retry?: true;
}

export interface FetchProxyOptions {
  /**
   * Which URLs may be fetched. Default: `publicHttpsUrl` (https, and not localhost, a private,
   * loopback or link-local IP, or a `.local` / `.internal` name). Narrow it to the hosts your
   * widgets need, e.g. `(url) => url.hostname.endsWith(".example.org")`.
   */
  allow?: (url: URL) => boolean;
  /**
   * Subrequests per call, redirects included. Default 40: Cloudflare Workers Free allows 50 per
   * invocation.
   */
  maxRequests?: number;
  /**
   * Bytes of bodies per call. Default 4 MiB: base64 grows them by a third, and AWS Lambda,
   * Netlify and Vercel cap responses at 4.5-6 MB. A single body larger than this fails (413).
   */
  maxBytes?: number;
  /** Redirects followed per request (each one is checked with `allow`). Default 3. */
  maxRedirects?: number;
  /** Per-request timeout. Default 20 s. */
  timeoutMs?: number;
  /** Requests accepted per call; more is an error. Default 256. */
  maxBatch?: number;
  /** The fetch to use (tests). */
  fetch?: typeof fetch;
}

const PRIVATE_V4: [number, number][] = [
  // [network, prefix length]
  [0x00000000, 8], // 0.0.0.0/8
  [0x0a000000, 8], // 10/8
  [0x64400000, 10], // 100.64/10 (CGNAT)
  [0x7f000000, 8], // 127/8
  [0xa9fe0000, 16], // 169.254/16 (link-local, cloud metadata)
  [0xac100000, 12], // 172.16/12
  [0xc0a80000, 16], // 192.168/16
  [0xe0000000, 3], // multicast and reserved
];

function ipv4(host: string): number | null {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

/**
 * Default `allow`: https URLs on public hosts. Hostnames aren't resolved, so a public name that
 * resolves to a private address passes; serverless functions generally can't reach private
 * networks, and no request carries credentials or custom headers.
 */
export function publicHttpsUrl(url: URL): boolean {
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host.startsWith("[")) return false; // IPv6 literals
  if (host === "localhost" || /\.(localhost|local|internal|home\.arpa)$/.test(host) || !host.includes(".")) return false;
  const v4 = ipv4(host);
  if (v4 !== null) return !PRIVATE_V4.some(([net, len]) => (v4 >>> (32 - len)) === (net >>> (32 - len)));
  return true;
}

function rangeHeader(r: FetchRequest): string | null {
  if (r.suffixLength !== undefined) return `bytes=-${r.suffixLength}`;
  if (r.offset !== undefined || r.length !== undefined) {
    const start = r.offset ?? 0;
    return r.length !== undefined ? `bytes=${start}-${start + r.length - 1}` : `bytes=${start}-`;
  }
  return null;
}

/** A server that ignored `Range` sent the whole body (200): cut the requested part out of it. */
function sliceFull(body: Uint8Array, r: FetchRequest): Uint8Array {
  if (r.suffixLength !== undefined) return body.subarray(Math.max(0, body.length - r.suffixLength));
  const start = r.offset ?? 0;
  return body.subarray(start, r.length !== undefined ? start + r.length : undefined);
}

function nonNegativeInt(v: unknown): boolean {
  return v === undefined || (Number.isInteger(v) && (v as number) >= 0);
}

const EMPTY = new Uint8Array(0);

/** The `FETCH_COMMAND` handler. */
export function fetchProxy(options: FetchProxyOptions = {}): ServerCommand {
  const allow = options.allow ?? publicHttpsUrl;
  const maxRequests = options.maxRequests ?? 40;
  const maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
  const maxRedirects = options.maxRedirects ?? 3;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxBatch = options.maxBatch ?? 256;
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));

  return async (msg) => {
    const requests = (msg as { requests?: unknown })?.requests;
    if (!Array.isArray(requests)) throw new Error(`${FETCH_COMMAND}: expected { requests: [{ url, offset?, length?, suffixLength? }] }`);
    if (requests.length > maxBatch) throw new Error(`${FETCH_COMMAND}: at most ${maxBatch} requests per call`);

    let subrequests = 0;
    let bytes = 0;
    const take = () => (subrequests < maxRequests ? (subrequests++, true) : false);

    const one = async (r: FetchRequest): Promise<[FetchResult, Uint8Array]> => {
      if (!r || typeof r.url !== "string") return [{ status: 0, error: "missing url" }, EMPTY];
      if (![r.offset, r.length, r.suffixLength].every(nonNegativeInt)) return [{ status: 0, error: "invalid range" }, EMPTY];
      let url: URL;
      try {
        url = new URL(r.url);
      } catch {
        return [{ status: 0, error: "invalid url" }, EMPTY];
      }
      const range = rangeHeader(r);
      for (let hop = 0; ; hop++) {
        if (!allow(url)) return [{ status: 0, error: `not allowed: ${url.origin}` }, EMPTY];
        if (!take()) return [{ status: 0, retry: true }, EMPTY];
        let res: Response;
        try {
          res = await doFetch(url.href, {
            method: "GET",
            headers: range ? { Range: range } : {},
            redirect: "manual",
            signal: AbortSignal.timeout(timeoutMs),
          });
        } catch (e) {
          return [{ status: 0, error: `fetch failed: ${e instanceof Error ? e.message : e}` }, EMPTY];
        }
        const location = res.headers.get("location");
        if (res.status >= 300 && res.status < 400 && location) {
          await res.body?.cancel().catch(() => {});
          if (hop >= maxRedirects) return [{ status: res.status, error: "too many redirects" }, EMPTY];
          url = new URL(location, url);
          continue;
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          return [{ status: res.status }, EMPTY];
        }
        const declared = Number(res.headers.get("content-length"));
        if (declared > maxBytes && !(range && res.status === 200)) {
          await res.body?.cancel().catch(() => {});
          return [{ status: 413, error: `larger than ${maxBytes} bytes` }, EMPTY];
        }
        let body: Uint8Array = new Uint8Array(await res.arrayBuffer());
        if (range && res.status === 200) body = sliceFull(body, r);
        if (body.length > maxBytes) return [{ status: 413, error: `larger than ${maxBytes} bytes` }, EMPTY];
        // The first body that fits always goes through, so every request eventually succeeds.
        if (bytes > 0 && bytes + body.length > maxBytes) return [{ status: 0, retry: true }, EMPTY];
        bytes += body.length;
        return [{ status: res.status }, body];
      }
    };

    const settled = await Promise.all(requests.map((r) => one(r as FetchRequest)));
    return [{ results: settled.map(([result]) => result) }, settled.map(([, body]) => body)];
  };
}
