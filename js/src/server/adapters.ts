/**
 * Adapters from a web-standard `fetch(Request) => Response` handler (e.g. `AnyMcpApp.fetch`) to
 * serverless platforms that don't speak web Requests natively. Platforms that do (Cloudflare
 * Workers, Vercel, Netlify, Deno Deploy, Bun) use `app.fetch` directly.
 *
 * Responses are buffered: the stateless MCP handler always ends its response (JSON or a
 * short-lived SSE stream), so nothing streams indefinitely.
 */

export type FetchHandler = (request: Request) => Response | Promise<Response>;

/** AWS Lambda Function URL / API Gateway HTTP API (payload v2.0) or REST API (v1.0) event. */
export interface LambdaHttpEvent {
  version?: string;
  rawPath?: string;
  rawQueryString?: string;
  path?: string;
  httpMethod?: string;
  headers?: Record<string, string | undefined> | null;
  multiValueHeaders?: Record<string, string[] | undefined> | null;
  queryStringParameters?: Record<string, string | undefined> | null;
  cookies?: string[];
  body?: string | null;
  isBase64Encoded?: boolean;
  requestContext?: { domainName?: string; http?: { method?: string; path?: string } };
}

export interface LambdaHttpResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  isBase64Encoded: boolean;
  cookies?: string[];
}

const TEXTUAL = /^(text\/|application\/(json|javascript|xml)|image\/svg)|charset=/i;

/** `export const handler = toLambdaHandler(app.fetch)` for Lambda Function URLs and API Gateway. */
export function toLambdaHandler(fetchHandler: FetchHandler): (event: LambdaHttpEvent) => Promise<LambdaHttpResult> {
  return async (event) => {
    const headers = new Headers();
    for (const [k, vs] of Object.entries(event.multiValueHeaders ?? {})) for (const v of vs ?? []) headers.append(k, v);
    for (const [k, v] of Object.entries(event.headers ?? {})) if (v !== undefined && !headers.has(k)) headers.set(k, v);
    if (event.cookies?.length) headers.set("cookie", event.cookies.join("; "));

    const method = (event.requestContext?.http?.method ?? event.httpMethod ?? "GET").toUpperCase();
    const host = headers.get("x-forwarded-host") ?? headers.get("host") ?? event.requestContext?.domainName ?? "localhost";
    const proto = headers.get("x-forwarded-proto") ?? "https";
    const path = event.rawPath ?? event.requestContext?.http?.path ?? event.path ?? "/";
    let query = event.rawQueryString ?? "";
    if (!query && event.queryStringParameters) {
      query = new URLSearchParams(
        Object.entries(event.queryStringParameters).filter((e): e is [string, string] => e[1] !== undefined),
      ).toString();
    }
    const url = `${proto}://${host}${path}${query ? `?${query}` : ""}`;

    let body: BodyInit | undefined;
    if (event.body != null && method !== "GET" && method !== "HEAD") {
      body = event.isBase64Encoded ? Buffer.from(event.body, "base64") : event.body;
    }
    const response = await fetchHandler(new Request(url, { method, headers, body }));

    const out: Record<string, string> = {};
    response.headers.forEach((v, k) => {
      if (k !== "set-cookie") out[k] = v;
    });
    const cookies = response.headers.getSetCookie?.() ?? [];
    const type = response.headers.get("content-type") ?? "";
    const isText = !type || TEXTUAL.test(type);
    const bytes = Buffer.from(await response.arrayBuffer());
    return {
      statusCode: response.status,
      headers: out,
      body: isText ? bytes.toString("utf-8") : bytes.toString("base64"),
      isBase64Encoded: !isText,
      ...(cookies.length ? { cookies } : {}),
    };
  };
}

/** The parts of a Node `IncomingMessage` / Express request the adapter uses. */
export interface NodeLikeRequest extends AsyncIterable<Uint8Array | string> {
  method?: string;
  url?: string;
  originalUrl?: string;
  protocol?: string;
  headers: Record<string, string | string[] | undefined>;
  /** Raw body captured by body-parsing middleware (Google Cloud Functions Framework, Firebase). */
  rawBody?: Uint8Array;
  /** Parsed body (Express `json()` middleware) when no raw body is available. */
  body?: unknown;
  readableEnded?: boolean;
  complete?: boolean;
}

/** The parts of a Node `ServerResponse` / Express response the adapter uses. */
export interface NodeLikeResponse {
  statusCode: number;
  setHeader(name: string, value: string | string[]): unknown;
  end(chunk?: Uint8Array): unknown;
}

async function readBody(req: NodeLikeRequest): Promise<Uint8Array | string | undefined> {
  if (req.rawBody) return req.rawBody;
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "string" || req.body instanceof Uint8Array) return req.body;
    return JSON.stringify(req.body);
  }
  if (req.readableEnded || req.complete) return undefined;
  const chunks: Uint8Array[] = [];
  for await (const c of req) chunks.push(typeof c === "string" ? Buffer.from(c) : c);
  return chunks.length ? Buffer.concat(chunks) : undefined;
}

/**
 * `(req, res) => ...` handler for Google Cloud Run functions (Functions Framework), Firebase
 * Functions, Express, or plain `node:http`.
 */
export function toNodeListener(fetchHandler: FetchHandler): (req: NodeLikeRequest, res: NodeLikeResponse) => Promise<void> {
  return async (req, res) => {
    try {
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) for (const item of v) headers.append(k, item);
        else if (v !== undefined) headers.set(k, v);
      }
      const method = (req.method ?? "GET").toUpperCase();
      const proto = (headers.get("x-forwarded-proto") ?? req.protocol ?? "http").split(",")[0].trim();
      const host = headers.get("x-forwarded-host") ?? headers.get("host") ?? "localhost";
      const url = `${proto}://${host}${req.originalUrl ?? req.url ?? "/"}`;
      const body = method === "GET" || method === "HEAD" ? undefined : await readBody(req);
      const response = await fetchHandler(new Request(url, { method, headers, body: body as BodyInit | undefined }));

      res.statusCode = response.status;
      const cookies = response.headers.getSetCookie?.() ?? [];
      response.headers.forEach((v, k) => {
        if (k !== "set-cookie") res.setHeader(k, v);
      });
      if (cookies.length) res.setHeader("set-cookie", cookies);
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (e) {
      console.error("[anymcpapp]", e);
      res.statusCode = 500;
      res.end();
    }
  };
}
