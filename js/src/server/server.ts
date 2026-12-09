/**
 * The stateless, frontend-only anymcpapp MCP server.
 *
 * Each widget becomes a tool (`<name>`) plus a UI resource (`ui://anymcpapp/<name>.html`). The
 * tool only echoes its (schema-validated, default-filled) arguments back as the widget's initial
 * state, so the server keeps no state and can run anywhere: `npx anymcpapp` (stdio or HTTP) or
 * a serverless function. Widgets that need Python (validators, observers, commands) use the
 * Python server instead.
 */
import { fromJsonSchema, McpServer, createMcpHandler, type CallToolResult } from "@modelcontextprotocol/server";
import { PROTOCOL_VERSION, RESULT_KEY, type Source, type WidgetPayload } from "../protocol.ts";
import {
  ANY_OBJECT_SCHEMA,
  DEFAULT_CDNS,
  importOrigins,
  isHref,
  originOf,
  schemaDefaults,
  validateDefinition,
  type CspDomains,
  type WidgetDefinition,
} from "./widget.ts";

export const RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";
export const VERSION = "0.1.0";

export interface AnyMcpAppOptions {
  /** The bundled view runtime (dist/anymcpapp.js; `import runtime from "anymcpapp/runtime-source"`). */
  runtimeJs: string;
  /** Server name shown to MCP clients. */
  name?: string;
  /**
   * URL browsers use to reach this server over HTTP. When set, inline ESM/CSS is served from
   * `<publicUrl>/anymcpapp/assets/` instead of being sent in each tool result.
   */
  publicUrl?: string;
  /** Origins declared in every widget's CSP (default: esm.sh, jsDelivr, unpkg). */
  cdnDomains?: string[];
  /**
   * Allowed `Host` header values for HTTP requests (DNS-rebinding protection), e.g.
   * `["localhost", "127.0.0.1", "my-tunnel.example"]`. Omit to allow any host.
   */
  allowedHosts?: string[];
}

const HTML = (title: string, runtime: string) => `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<style>
  html, body { margin: 0; padding: 0; background: transparent; }
  .anymcpapp-error { margin: 8px; padding: 8px; font: 12px/1.4 ui-monospace, monospace; white-space: pre-wrap; color: #b42318; }
</style>
</head>
<body>
<div id="anymcpapp-root"></div>
<script type="module">${runtime.replaceAll("</script", "<\\/script")}</script>
</body>
</html>
`;

async function hashText(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}

const ASSET_PREFIX = "/anymcpapp/assets/";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "*",
  "Access-Control-Expose-Headers": "mcp-session-id, mcp-protocol-version",
};

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export interface AnyMcpApp {
  /** A fresh MCP server with every widget registered (for stdio or custom transports). */
  createServer(): McpServer;
  /**
   * Web-standard HTTP handler: MCP at `/mcp` (or any path ending in `/mcp`), assets at
   * `/anymcpapp/assets/*`, CORS everywhere. Pass it straight to Cloudflare Workers, Deno,
   * Bun, Vercel, Netlify, or wrap it with `anymcpapp/adapters` for Lambda and Node.
   */
  fetch(request: Request): Promise<Response>;
  /** The CSP computed for a widget's UI resource. */
  csp(name: string): Required<Pick<CspDomains, "resourceDomains" | "connectDomains">> & CspDomains;
}

export function createAnyMcpApp(widgets: WidgetDefinition[], options: AnyMcpAppOptions): AnyMcpApp {
  const publicUrl = options.publicUrl?.replace(/\/+$/, "");
  const cdns = options.cdnDomains ?? DEFAULT_CDNS;
  const assets = new Map<string, { type: string; text: string }>();
  const names = new Set<string>();
  for (const w of widgets) {
    validateDefinition(w);
    if (names.has(w.name)) throw new Error(`duplicate widget name ${w.name}`);
    names.add(w.name);
  }

  const cspCache = new Map<string, ReturnType<AnyMcpApp["csp"]>>();
  async function computeCsp(w: WidgetDefinition) {
    const domains = new Set(cdns);
    if (publicUrl) domains.add(originOf(publicUrl));
    for (const src of [await resolve(w.esm), await resolve(w.css ?? null)]) {
      if (!src) continue;
      if ("url" in src && isHref(src.url)) domains.add(originOf(src.url));
      if ("text" in src) for (const o of importOrigins(src.text)) domains.add(o);
    }
    const csp: ReturnType<AnyMcpApp["csp"]> = {
      resourceDomains: [...new Set([...domains, ...(w.csp?.resourceDomains ?? [])])].sort(),
      connectDomains: [...new Set([...domains, ...(w.csp?.connectDomains ?? [])])].sort(),
    };
    if (w.csp?.frameDomains?.length) csp.frameDomains = [...w.csp.frameDomains].sort();
    if (w.csp?.baseUriDomains?.length) csp.baseUriDomains = [...w.csp.baseUriDomains].sort();
    cspCache.set(w.name, csp);
    return csp;
  }

  async function resolve<T>(src: T | (() => T | Promise<T>)): Promise<T> {
    return typeof src === "function" ? await (src as () => T | Promise<T>)() : src;
  }

  async function deliver(src: Source | null, ext: "js" | "css"): Promise<Source | null> {
    if (!src || "url" in src || !publicUrl) return src;
    const file = `${await hashText(src.text)}.${ext}`;
    assets.set(file, { type: ext === "js" ? "text/javascript" : "text/css", text: src.text });
    return { url: `${publicUrl}/anymcpapp/assets/${file}` };
  }

  /** Look up an asset by content-hash name; on a miss (e.g. another serverless isolate) recompute from the definitions. */
  async function findAsset(file: string) {
    if (!assets.has(file)) {
      for (const w of widgets) {
        await deliver(await resolve(w.esm), "js");
        await deliver(await resolve(w.css ?? null), "css");
      }
    }
    return assets.get(file);
  }

  async function render(w: WidgetDefinition, args: Record<string, unknown>): Promise<CallToolResult> {
    const state = { ...structuredClone(w.initialState ?? {}), ...schemaDefaults(w.inputSchema), ...args };
    const instance = crypto.randomUUID().replaceAll("-", "");
    const payload: WidgetPayload = {
      version: PROTOCOL_VERSION,
      widget: w.name,
      instance,
      esm: (await deliver(await resolve(w.esm), "js"))!,
      css: await deliver(await resolve(w.css ?? null), "css"),
      state,
      buffer_paths: [],
      buffers: [],
      model_context: w.modelContext !== false,
      backend: false,
    };
    let summary = JSON.stringify(state);
    if (summary.length > 4000) summary = `${summary.slice(0, 4000)}… (truncated)`;
    return {
      content: [
        {
          type: "text",
          text: `Displayed the "${w.name}" widget to the user (instance "${instance}"). Initial state: ${summary}`,
        },
      ],
      structuredContent: { [RESULT_KEY]: payload },
    };
  }

  function createServer(): McpServer {
    const server = new McpServer({ name: options.name ?? "anymcpapp", version: VERSION });
    for (const w of widgets) {
      const uri = `ui://anymcpapp/${w.name}.html`;
      const description =
        `${w.description ?? `Display the ${w.name} widget.`}\n\n` +
        "Renders an interactive widget for the user. Arguments are the widget's initial state. " +
        (w.modelContext !== false ? "The user's later changes are reported to you automatically." : "");
      server.registerTool(
        w.name,
        {
          description,
          inputSchema: fromJsonSchema<Record<string, unknown>>((w.inputSchema ?? ANY_OBJECT_SCHEMA) as any),
          _meta: { ui: { resourceUri: uri }, "ui/resourceUri": uri },
        },
        async (args: Record<string, unknown>) => render(w, args ?? {}),
      );
      server.registerResource(`${w.name} view`, uri, { mimeType: RESOURCE_MIME_TYPE }, async () => ({
        contents: [
          {
            uri,
            mimeType: RESOURCE_MIME_TYPE,
            text: HTML(w.name, options.runtimeJs),
            _meta: { ui: { csp: cspCache.get(w.name) ?? (await computeCsp(w)) } },
          },
        ],
      }));
    }
    return server;
  }

  const mcpHandler = createMcpHandler(() => createServer());
  const allowed = options.allowedHosts?.map((h) => h.toLowerCase());

  return {
    createServer,
    csp(name) {
      const c = cspCache.get(name);
      if (!c) throw new Error(`CSP for ${name} not computed yet (read its resource first)`);
      return c;
    },
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      if (allowed) {
        const host = (request.headers.get("host") ?? url.host).toLowerCase().replace(/:\d+$/, "");
        if (!allowed.includes(host)) return withCors(new Response("forbidden host", { status: 403 }));
      }
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
      // Match path suffixes so the app also works when mounted under a prefix (`/api/mcp` on
      // Vercel, `/.netlify/functions/mcp`, an API Gateway stage, ...).
      const assetAt = url.pathname.indexOf(ASSET_PREFIX);
      if (assetAt >= 0) {
        const asset = publicUrl ? await findAsset(url.pathname.slice(assetAt + ASSET_PREFIX.length)) : undefined;
        if (!asset) return withCors(new Response("not found", { status: 404 }));
        return withCors(
          new Response(asset.text, {
            headers: { "Content-Type": asset.type, "Cache-Control": "public, max-age=31536000, immutable" },
          }),
        );
      }
      if (url.pathname.replace(/\/+$/, "").endsWith("/mcp")) return withCors(await mcpHandler.fetch(request));
      return withCors(new Response("not found", { status: 404 }));
    },
  };
}
