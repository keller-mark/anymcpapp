/**
 * The npx anymcpapp MCP server (no Python; runs anywhere: `npx anymcpapp` over stdio or HTTP, or a
 * serverless function).
 *
 * Each widget becomes a tool (`<name>`) plus a UI resource (`ui://anymcpapp/<name>.html`). The
 * tool echoes its (schema-validated, default-filled) arguments back as the widget's initial state.
 *
 * By default the server is stateless (frontend-only): state lives in the view. The model changes a
 * displayed widget through the view's app-provided tools on hosts that support them; otherwise it
 * calls the widget tool again, which displays a new copy with the new state.
 *
 * Opt-in (`state: memoryStore()` / `keyValueStore(...)`, CLI `--state`): the server keeps each
 * displayed widget's state in a `StateStore`, so the model can read and change it on any host with
 * `anymcpapp_get_state` / `anymcpapp_set_state`, the same tools as the Python server. The view
 * reports its changes over `anymcpapp_comm` and polls it for the model's, or, with a `PushHub`
 * (`push`), holds a WebSocket open and syncs when the server rings it.
 *
 * Stored state is scoped: every record lives under the scope of the connection that displayed it
 * (see `AnyMcpAppOptions.scope`), and a caller in another scope cannot read, change, or restore
 * it, even with the instance id. A caller with no scope of its own (anonymous HTTP, unless
 * `allowSharedState`) gets no server-side state at all: its widgets are stateless. Widgets that
 * need Python (validators, observers, commands) use the Python server.
 *
 * Opt-in browser-local state (`localState`, CLI `--local-state`): nothing is stored server-side;
 * views keep their state in `localStorage`. The model changes a displayed widget with
 * `anymcpapp_set_state` (widget name, instance id, patch): the server only validates the patch,
 * and the tool's result view writes it to `localStorage`, where the widget's view picks it up.
 */
import { fromJsonSchema, McpServer, createMcpHandler, type CallToolResult, type McpRequestContext } from "@modelcontextprotocol/server";
import {
  COMM_TOOL,
  INVOKE_TOOL,
  LOCAL_PATCH_KEY,
  PROTOCOL_VERSION,
  RESULT_KEY,
  type CommData,
  type CommMessage,
  type CommToolArgs,
  type CommToolResult,
  type InvokeToolArgs,
  type InvokeToolResult,
  type LocalPatchPayload,
  type Source,
  type WidgetPayload,
} from "../protocol.ts";
import { GET_STATE_TOOL, SET_STATE_TOOL, resultText, toolDescriptionSuffix, validatePatch } from "../describe.ts";
import { decodeState, describeEncoded, encodeState, type InstanceRecord, type StateStore } from "./state.ts";
import { PUSH_CHANNEL, type PushHub } from "./push.ts";
import type { ServerCommand } from "./proxy.ts";
import { base64ToDataView, bytesToBase64 } from "../buffers.ts";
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
export const VERSION = "0.4.0";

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
  /**
   * Opt-in server-side state. Default (omitted or `false`): stateless and frontend-only; to change
   * a displayed widget, the model uses its app-provided tools (on hosts that support them) or calls
   * the widget tool again, which displays a new copy.
   *
   * With a store, the server keeps each displayed widget's state, so the model can read and change
   * it in place on any host with `anymcpapp_get_state` / `anymcpapp_set_state`. The cost: views
   * poll the server, and every user change is written to the store. `memoryStore()` suits stdio
   * and single-process servers. On serverless platforms that run many instances, pass a shared
   * store (`keyValueStore(...)`).
   */
  state?: StateStore | false;
  /**
   * Opt-in, and mutually exclusive with `state`: widgets stay frontend-only, but each view keeps
   * its widget's state in the browser's `localStorage` under the instance id and reads it back
   * when the host displays the same instance again (e.g. replays the tool result after the chat
   * page is reloaded). Nothing is stored on the server, so no per-user scope is needed. Whether a
   * reload keeps it depends on the host's sandbox origin.
   *
   * The model changes a displayed widget with `anymcpapp_set_state` (`widget`, `instance`,
   * `state`): the server validates the patch and returns it to a small view of its own, which
   * writes it to `localStorage`; the widget's view, if displayed in the same sandbox origin,
   * applies it at once, and later displays of the instance start from it. (There is no
   * `anymcpapp_get_state`: the model sees the state through the views' model context.)
   */
  localState?: boolean;
  /** How often the view polls for the model's changes (ms), backing off when idle. 0: never. Default 2000. */
  syncIntervalMs?: number;
  /**
   * Opt-in (needs `state`): push the model's changes to views over a WebSocket instead of having
   * them poll. `durableObjectPushHub(env.ANYMCPAPP)` on Cloudflare Workers, `memoryPushHub()`
   * on Deno Deploy. Views connect to `<base>/anymcpapp/push/<channel>`, where `<base>` is
   * `publicUrl` or else the URL of the HTTP request that displayed the widget, minus its trailing
   * `/mcp` (stdio connections without `publicUrl` or `pushUrl` keep polling). A view whose socket
   * fails or closes falls back to polling (`syncIntervalMs`) while it reconnects.
   */
  push?: PushHub | false;
  /**
   * With `push`: the base URL views open their push sockets at (`<pushUrl>/anymcpapp/push/<channel>`),
   * instead of `publicUrl` / the request URL. For a stdio server that listens for push sockets on
   * a port of its own (`servePush` in `anymcpapp/node`).
   */
  pushUrl?: string;
  /**
   * Who may reach a stored widget. Each record is stored under the scope of the caller that
   * displayed it, and only callers with the same scope can read, change, or restore it. Return a
   * stable string unique to one user (e.g. a verified user id your platform's auth sets), or
   * `undefined` for the default:
   *   - authenticated HTTP (`authInfo`): the client id and subject (`extra.sub`) of the token;
   *   - stdio and other `createServer()` connections: that connection;
   *   - anonymous HTTP: none, so nothing is stored for that caller and its widgets are stateless
   *     (HTTP MCP is per-request: there is no transport session to bind to). See `allowSharedState`.
   * Never return a value that several users share: they could read and change each other's widgets.
   */
  scope?: (ctx: McpRequestContext | undefined) => string | undefined;
  /**
   * UNSAFE outside single-user deployments. Lets anonymous HTTP callers (no `authInfo`, no
   * `scope` result) use server-side state in one scope shared by everyone who can reach the
   * endpoint: any of them holding a widget's instance id can read and change it, so one user's
   * widget state can leak into another's session. Only for local development or an endpoint
   * that only you can reach. Default `false`: such callers get stateless widgets.
   */
  allowSharedState?: boolean;
  /**
   * Opt-in server commands, by name: `experimental.invoke(name, msg, { buffers })` in a view runs
   * `commands[name]` here (in JS) through the app-only `anymcpapp_invoke` tool, with or without
   * `state`. `{ [FETCH_COMMAND]: fetchProxy() }` lets views fetch URLs their CSP blocks (see
   * proxy.ts). Anyone who can reach the server can call them: keep them narrow.
   */
  commands?: Record<string, ServerCommand>;
}

export const SYNC_INTERVAL_MS = 2000;
const RESERVED_NAMES = new Set([COMM_TOOL, GET_STATE_TOOL, SET_STATE_TOOL, INVOKE_TOOL]);
const COMMAND_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
/** Instance ids are 128 random bits as 32 hex digits; anything else is never stored or looked up. */
const INSTANCE_ID = /^[0-9a-f]{32}$/;

/** The scope every anonymous HTTP caller shares when `allowSharedState` is on. */
export const SHARED_SCOPE = "shared:anonymous-http";

/**
 * The default scope of a connection (see `AnyMcpAppOptions.scope`), or `undefined` when it has
 * none: an anonymous HTTP caller, unless `allowSharedState`.
 */
export function defaultScope(
  ctx: McpRequestContext | undefined,
  { allowSharedState = false }: { allowSharedState?: boolean } = {},
): string | undefined {
  const auth = ctx?.authInfo;
  if (auth) {
    const sub = (auth.extra as Record<string, unknown> | undefined)?.sub;
    return `auth:${JSON.stringify([auth.clientId ?? null, typeof sub === "string" ? sub : null])}`;
  }
  if (ctx?.requestInfo) return allowSharedState ? SHARED_SCOPE : undefined;
  return `connection:${crypto.randomUUID()}`;
}

export const SHARED_STATE_WARNING =
  "allowSharedState is on: anonymous HTTP callers share one state scope, so anyone who can reach " +
  "this endpoint and holds a widget's instance id can read and change it. Use it only for local " +
  "development or an endpoint that only you can reach.";

const NO_SCOPE_NOTICE =
  "server-side state is off for anonymous HTTP requests: there is no per-user scope to store it " +
  "under, so their widgets are stateless. Add authentication or a `scope` option to enable it.";

/** A state store restricted to one scope: keys are prefixed with a hash of the scope. */
interface Scope {
  key(instance: string): Promise<string>;
  get(instance: string): Promise<InstanceRecord | undefined>;
  set(instance: string, record: InstanceRecord): Promise<void>;
}

function scoped(store: StateStore, scope: string): Scope {
  const prefix = (async () => {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(scope));
    return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
  })();
  const key = async (instance: string) => `${await prefix}:${instance}`;
  return {
    key,
    async get(instance) {
      if (!INSTANCE_ID.test(instance)) return undefined;
      return (await store.get(await key(instance))) ?? undefined;
    },
    async set(instance, record) {
      if (!INSTANCE_ID.test(instance)) throw new Error(`invalid instance id ${JSON.stringify(instance)}`);
      await store.set(await key(instance), record);
    },
  };
}

type ToolResult = CallToolResult;

function errorResult(text: string): ToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function truncate(text: string, limit = 4000): string {
  return text.length > limit ? `${text.slice(0, limit)}… (truncated)` : text;
}

const HTML = (title: string, runtime: string) => `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<style>
  html, body { margin: 0; padding: 0; background: transparent; }
  .anymcpapp-patch { margin: 4px 8px; font: 12px/1.4 system-ui, sans-serif; opacity: 0.7; }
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
const PUSH_PREFIX = "/anymcpapp/push/";

/** Where views reach the HTTP endpoint: `publicUrl`, else the request URL minus its trailing `/mcp`. */
function baseUrl(publicUrl: string | undefined, ctx: McpRequestContext | undefined): string | undefined {
  if (publicUrl) return publicUrl;
  const url = ctx?.requestInfo?.url;
  if (!url) return undefined;
  const { origin, pathname } = new URL(url);
  return origin + pathname.replace(/\/+$/, "").replace(/\/mcp$/, "");
}

/** `http(s)://host/base` -> `ws(s)://host/base`. */
const toWs = (url: string) => url.replace(/^http/, "ws");

/** Push channel of a scoped store key: a hash, so the URL reveals neither the scope nor the key. */
async function pushChannel(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`anymcpapp-push:${key}`));
  return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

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
  /**
   * A fresh MCP server with every widget registered (for stdio or custom transports). Widget state
   * it stores is scoped to it (one connection) unless `ctx` or the `scope` option says otherwise.
   */
  createServer(ctx?: McpRequestContext): McpServer;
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
  const store = options.state || null;
  const syncIntervalMs = options.syncIntervalMs ?? SYNC_INTERVAL_MS;
  const push = options.push || null;
  if (push && !store) throw new Error("`push` needs server-side state (`state`)");
  const pushUrl = options.pushUrl?.replace(/\/+$/, "");
  if (pushUrl && !push) throw new Error("`pushUrl` needs `push`");
  const localState = options.localState === true;
  if (localState && store) throw new Error("`localState` and `state` are mutually exclusive: pick browser-local or server-side state");
  const allowSharedState = options.allowSharedState === true;
  if (allowSharedState && !store) throw new Error("`allowSharedState` needs server-side state (`state`)");
  if (allowSharedState) console.warn(`[anymcpapp] WARNING: ${SHARED_STATE_WARNING}`);
  let noticedNoScope = false;
  const commands = new Map(Object.entries(options.commands ?? {}));
  for (const [name, fn] of commands) {
    if (!COMMAND_NAME.test(name)) throw new Error(`invalid command name ${JSON.stringify(name)}`);
    if (typeof fn !== "function") throw new Error(`command ${name} is not a function`);
  }
  const byName = new Map<string, WidgetDefinition>();
  for (const w of widgets) {
    validateDefinition(w);
    if (byName.has(w.name)) throw new Error(`duplicate widget name ${w.name}`);
    if ((store || localState || commands.size) && RESERVED_NAMES.has(w.name)) throw new Error(`widget name ${w.name} is reserved`);
    byName.set(w.name, w);
  }

  // Serialize operations on one instance within this process (comm round trips and the model's
  // set_state interleave at every await otherwise). Across processes the store is last-writer-wins.
  const locks = new Map<string, Promise<unknown>>();
  function locked<T>(instance: string, fn: () => Promise<T>): Promise<T> {
    const run = (locks.get(instance) ?? Promise.resolve()).then(fn);
    const tail = run.catch(() => {});
    locks.set(instance, tail);
    void tail.then(() => {
      if (locks.get(instance) === tail) locks.delete(instance);
    });
    return run;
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

  async function render(
    w: WidgetDefinition,
    args: Record<string, unknown>,
    scope: Scope | null,
    base: string | undefined,
  ): Promise<CallToolResult> {
    const state = { ...structuredClone(w.initialState ?? {}), ...schemaDefaults(w.inputSchema), ...args };
    const instance = crypto.randomUUID().replaceAll("-", "");
    const backend = scope !== null;
    if (scope) await scope.set(instance, { widget: w.name, state: encodeState(state), pending: null });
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
      backend,
      state_schema: w.inputSchema ?? ANY_OBJECT_SCHEMA,
    };
    if (backend) Object.assign(payload, { python: false, sync_interval_ms: syncIntervalMs });
    else if (localState) payload.local_state = true;
    if (commands.size) payload.commands = [...commands.keys()];
    if (scope && push && base) payload.push_url = `${toWs(base)}${PUSH_PREFIX}${await pushChannel(await scope.key(instance))}`;
    const summary = truncate(JSON.stringify(state));
    return {
      content: [{ type: "text", text: resultText(w.name, instance, summary, backend, !backend && localState) }],
      structuredContent: { [RESULT_KEY]: payload },
    };
  }

  function updateMessage(patch: Record<string, unknown>): CommMessage {
    const { state, buffer_paths, buffers } = encodeState(patch);
    return { data: { method: "update", state, buffer_paths }, buffers };
  }

  /** `anymcpapp_comm`: the view's changes in, the model's pending changes out (Python server semantics). */
  async function handleComm(scope: Scope, { instance, message, restore }: CommToolArgs): Promise<ToolResult> {
    if (!INSTANCE_ID.test(instance)) return errorResult(`invalid instance id ${JSON.stringify(instance)}`);
    return locked(await scope.key(instance), async () => {
      let rec: InstanceRecord | undefined = await scope.get(instance);
      let dirty = false;
      if (!rec && restore) {
        // Only ever into the caller's own scope: a view can restore its widget, never reach another scope's.
        // This process doesn't know the instance (restart, another serverless instance, eviction):
        // recreate it from the view's snapshot, which already includes this message's values.
        if (!byName.has(restore.widget)) return errorResult(`cannot restore unknown widget ${JSON.stringify(restore.widget)}`);
        const { widget, state, buffer_paths, buffers } = restore;
        rec = { widget, state: { state: state ?? {}, buffer_paths: buffer_paths ?? [], buffers: buffers ?? [] }, pending: null };
        dirty = true;
      }
      if (!rec) return { content: [], structuredContent: { messages: [], unknown_instance: true } satisfies CommToolResult };

      const data = (message?.data ?? {}) as CommData;
      if (!["update", "custom", "sync"].includes(data.method)) return errorResult(`unsupported comm method ${JSON.stringify(data.method)}`);
      const pending = decodeState(rec.pending);
      if (data.method === "update") {
        const update = decodeState({ state: data.state ?? {}, buffer_paths: data.buffer_paths ?? [], buffers: message.buffers ?? [] });
        rec.state = encodeState({ ...decodeState(rec.state), ...update });
        for (const k of Object.keys(update)) delete pending[k]; // the view's value is newer than the model's
        dirty = true;
      }
      // "custom" (model.send): nothing runs server-side here, so there is no reply.
      // A full sync (a view that just mounted, maybe from a replayed tool result) gets the whole
      // state, which already includes the pending keys.
      const full = data.method === "sync" && data.full === true;
      const messages = full ? [updateMessage(decodeState(rec.state))] : Object.keys(pending).length ? [updateMessage(pending)] : [];
      if (rec.pending) {
        rec.pending = null;
        dirty = true;
      }
      if (dirty) await scope.set(instance, rec);
      return { content: [], structuredContent: { messages } satisfies CommToolResult };
    });
  }

  /** `anymcpapp_invoke`: run a server command for a view's `experimental.invoke`. */
  async function handleInvoke(args: InvokeToolArgs, ctx: McpRequestContext | undefined): Promise<ToolResult> {
    const command = commands.get(args?.name);
    if (!command) return errorResult(`unknown command ${JSON.stringify(args?.name)}`);
    if (!byName.has(args.widget)) return errorResult(`unknown widget ${JSON.stringify(args.widget)}`);
    try {
      const buffers = (args.buffers ?? []).map((b) => {
        const v = base64ToDataView(b);
        return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      });
      const [response, out = []] = await command(args.msg, buffers, { widget: args.widget, instance: args.instance, request: ctx });
      const result: InvokeToolResult = { response: response ?? null, buffers: out.map((b) => bytesToBase64(b)) };
      return { content: [], structuredContent: result as unknown as Record<string, unknown> };
    } catch (e) {
      return errorResult(`command ${args.name} failed: ${e instanceof Error ? e.message : e}`);
    }
  }

  function registerInvokeTool(server: McpServer, ctx: McpRequestContext | undefined): void {
    server.registerTool(
      INVOKE_TOOL,
      {
        description: "(Called by the widget view, not the model.) Run a server command for experimental.invoke.",
        inputSchema: fromJsonSchema<InvokeToolArgs>({
          type: "object",
          properties: {
            widget: { type: "string" },
            instance: { type: "string" },
            name: { type: "string" },
            msg: {},
            buffers: { type: "array", items: { type: "string" } },
          },
          required: ["widget", "name"],
        } as any),
        _meta: { ui: { visibility: ["app"] } },
      },
      async (args: InvokeToolArgs) => handleInvoke(args, ctx),
    );
  }

  function unknownInstance(instance: string): ToolResult {
    return errorResult(
      `unknown widget instance ${JSON.stringify(instance)} (it may have expired; it comes back when the user ` +
        "interacts with the widget, or display a new one)",
    );
  }

  function stateResult(rec: InstanceRecord, instance: string): ToolResult {
    const state = describeEncoded(rec.state);
    return {
      content: [{ type: "text", text: truncate(JSON.stringify({ widget: rec.widget, instance, state }), 8000) }],
      structuredContent: { widget: rec.widget, instance, state },
    };
  }

  // Another scope's instances answer exactly like nonexistent ones, so ids can't be probed.
  async function getState(scope: Scope, instance: string): Promise<ToolResult> {
    const rec = await scope.get(instance);
    return rec ? stateResult(rec, instance) : unknownInstance(instance);
  }

  async function setState(scope: Scope, instance: string, patch: Record<string, unknown>): Promise<ToolResult> {
    if (!INSTANCE_ID.test(instance)) return unknownInstance(instance);
    return locked(await scope.key(instance), async () => {
      const rec = await scope.get(instance);
      if (!rec) return unknownInstance(instance);
      const w = byName.get(rec.widget);
      if (!w) return errorResult(`widget ${JSON.stringify(rec.widget)} is not served here`);
      const errors = patch && Object.keys(patch).length ? validatePatch(patch, w.inputSchema) : ["pass at least one state key to change"];
      if (errors.length) return errorResult(`Not changed: ${errors.join("; ")}.`);
      rec.state = encodeState({ ...decodeState(rec.state), ...patch });
      rec.pending = encodeState({ ...decodeState(rec.pending), ...patch });
      await scope.set(instance, rec);
      if (push) {
        // Best effort: a view that misses the ring still gets the change on its next sync.
        try {
          await push.notify(await pushChannel(await scope.key(instance)));
        } catch (e) {
          console.error("[anymcpapp] push notify failed", e);
        }
      }
      return stateResult(rec, instance);
    });
  }

  function registerStateTools(server: McpServer, scope: Scope): void {
    server.registerTool(
      COMM_TOOL,
      {
        description: "(Called by the widget view, not the model.) Deliver a widget comm message.",
        inputSchema: fromJsonSchema<CommToolArgs>({
          type: "object",
          properties: { instance: { type: "string" }, message: { type: "object" }, restore: { type: "object" } },
          required: ["instance", "message"],
        } as any),
        _meta: { ui: { visibility: ["app"] } },
      },
      async (args: CommToolArgs) => handleComm(scope, args),
    );
    server.registerTool(
      GET_STATE_TOOL,
      {
        description:
          "Read the current state of a widget displayed to the user, including the user's changes. " +
          "`instance` is the id from the widget tool's result. Each widget tool's description lists its state keys.",
        inputSchema: fromJsonSchema<{ instance: string }>({
          type: "object",
          properties: { instance: { type: "string", description: "Instance id from the widget tool's result" } },
          required: ["instance"],
        } as any),
        annotations: { readOnlyHint: true },
      },
      async ({ instance }: { instance: string }) => getState(scope, instance),
    );
    server.registerTool(
      SET_STATE_TOOL,
      {
        description:
          "Change the state of a widget displayed to the user. `instance` is the id from the widget tool's " +
          "result. `state` holds only the keys to change (each widget tool's description lists its keys and " +
          "types). The displayed widget updates within a few seconds, and the resulting state is returned.",
        inputSchema: fromJsonSchema<{ instance: string; state: Record<string, unknown> }>({
          type: "object",
          properties: {
            instance: { type: "string", description: "Instance id from the widget tool's result" },
            state: { type: "object", description: "The keys to change and their new values", additionalProperties: true },
          },
          required: ["instance", "state"],
        } as any),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      },
      async ({ instance, state }: { instance: string; state: Record<string, unknown> }) => setState(scope, instance, state),
    );
  }

  const LOCAL_PATCH_URI = `ui://anymcpapp/${SET_STATE_TOOL}.html`;

  /** Local state: validate the model's patch and hand it to the browser (see `LocalPatchPayload`). */
  function localSetState(widget: string, instance: string, patch: Record<string, unknown>): ToolResult {
    const w = byName.get(widget);
    if (!w) return errorResult(`unknown widget ${JSON.stringify(widget)} (served: ${[...byName.keys()].join(", ")})`);
    if (!INSTANCE_ID.test(instance)) return errorResult(`invalid instance id ${JSON.stringify(instance)}`);
    const errors = patch && typeof patch === "object" && Object.keys(patch).length
      ? validatePatch(patch, w.inputSchema)
      : ["pass at least one state key to change"];
    if (errors.length) return errorResult(`Not changed: ${errors.join("; ")}.`);
    const payload: LocalPatchPayload = {
      version: PROTOCOL_VERSION,
      widget,
      instance,
      patch_id: crypto.randomUUID().replaceAll("-", ""),
      state: patch,
    };
    const text =
      `Sent ${truncate(JSON.stringify(patch))} to the "${widget}" widget (instance "${instance}"). The user's browser ` +
      "applies it to the displayed widget, and to the widget when it is shown again. The widget's state is " +
      "reported back to you once it changes.";
    return { content: [{ type: "text", text }], structuredContent: { [LOCAL_PATCH_KEY]: payload } };
  }

  function registerLocalSetStateTool(server: McpServer): void {
    server.registerTool(
      SET_STATE_TOOL,
      {
        description:
          "Change the state of a widget displayed to the user. `widget` is the widget tool's name and `instance` " +
          "the id from its result. `state` holds only the keys to change (each widget tool's description lists " +
          "its keys and types). The change is applied in the user's browser.",
        inputSchema: fromJsonSchema<{ widget: string; instance: string; state: Record<string, unknown> }>({
          type: "object",
          properties: {
            widget: { type: "string", enum: [...byName.keys()], description: "Name of the widget tool that displayed the widget" },
            instance: { type: "string", description: "Instance id from the widget tool's result" },
            state: { type: "object", description: "The keys to change and their new values", additionalProperties: true },
          },
          required: ["widget", "instance", "state"],
        } as any),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
        _meta: { ui: { resourceUri: LOCAL_PATCH_URI }, "ui/resourceUri": LOCAL_PATCH_URI },
      },
      async ({ widget, instance, state }: { widget: string; instance: string; state: Record<string, unknown> }) =>
        localSetState(widget, instance, state),
    );
    server.registerResource(`${SET_STATE_TOOL} view`, LOCAL_PATCH_URI, { mimeType: RESOURCE_MIME_TYPE }, async () => ({
      contents: [
        {
          uri: LOCAL_PATCH_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: HTML(SET_STATE_TOOL, options.runtimeJs),
          _meta: { ui: { csp: { resourceDomains: [], connectDomains: [] } } },
        },
      ],
    }));
  }

  /** `ctx`: the HTTP request context (`createMcpHandler` passes it); omitted for stdio and other connections. */
  function createServer(ctx?: McpRequestContext): McpServer {
    const server = new McpServer({ name: options.name ?? "anymcpapp", version: VERSION });
    // No scope (anonymous HTTP without allowSharedState): this caller gets stateless widgets.
    const scopeName = store ? (options.scope?.(ctx) ?? defaultScope(ctx, { allowSharedState })) : undefined;
    if (store && scopeName === undefined && !noticedNoScope) {
      noticedNoScope = true;
      console.warn(`[anymcpapp] ${NO_SCOPE_NOTICE}`);
    }
    const scope = store && scopeName !== undefined ? scoped(store, scopeName) : null;
    const base = pushUrl ?? baseUrl(publicUrl, ctx);
    // Views open their push socket at the base's ws(s) origin: the CSP must allow it.
    const pushOrigin = push && scope && base ? originOf(toWs(base)) : null;
    if (scope) registerStateTools(server, scope);
    else if (localState) registerLocalSetStateTool(server);
    if (commands.size) registerInvokeTool(server, ctx);
    for (const w of widgets) {
      const uri = `ui://anymcpapp/${w.name}.html`;
      const description =
        `${w.description ?? `Display the ${w.name} widget.`}\n\n` +
        toolDescriptionSuffix({
          widget: w.name,
          schema: w.inputSchema,
          backend: scope !== null,
          python: false,
          modelContext: w.modelContext !== false,
          localState: scope === null && localState,
        });
      server.registerTool(
        w.name,
        {
          description,
          inputSchema: fromJsonSchema<Record<string, unknown>>((w.inputSchema ?? ANY_OBJECT_SCHEMA) as any),
          _meta: { ui: { resourceUri: uri }, "ui/resourceUri": uri },
        },
        async (args: Record<string, unknown>) => render(w, args ?? {}, scope, base),
      );
      server.registerResource(`${w.name} view`, uri, { mimeType: RESOURCE_MIME_TYPE }, async () => {
        let csp = cspCache.get(w.name) ?? (await computeCsp(w));
        if (pushOrigin) csp = { ...csp, connectDomains: [...new Set([...csp.connectDomains, pushOrigin])].sort() };
        return {
          contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: HTML(w.name, options.runtimeJs), _meta: { ui: { csp } } }],
        };
      });
    }
    return server;
  }

  const mcpHandler = createMcpHandler((ctx) => createServer(ctx));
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
      const pushAt = url.pathname.indexOf(PUSH_PREFIX);
      if (pushAt >= 0) {
        const channel = url.pathname.slice(pushAt + PUSH_PREFIX.length);
        if (!push || !PUSH_CHANNEL.test(channel)) return withCors(new Response("not found", { status: 404 }));
        if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
          return withCors(new Response("expected a WebSocket upgrade", { status: 426, headers: { Upgrade: "websocket" } }));
        }
        return push.accept(request, channel); // a 101 response: returned as is
      }
      if (url.pathname.replace(/\/+$/, "").endsWith("/mcp")) return withCors(await mcpHandler.fetch(request));
      return withCors(new Response("not found", { status: 404 }));
    },
  };
}
