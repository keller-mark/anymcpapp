/**
 * Glue between the MCP Apps `App` (host bridge) and an AFM widget:
 *   tool result (structuredContent.anymcpapp) -> load ESM/CSS, build model, mount widget
 *   model.save_changes() / model.send()        -> app-only tool `anymcpapp_comm` on the server
 *   widget state                               -> ui/update-model-context (so the LLM can see it)
 *   app-provided tools <widget>_get/set_state  -> let the LLM read and change the live widget
 *   backend changes made by the model          -> periodic `sync` round trips, or a `sync` when the
 *                                                 server rings the view's push WebSocket
 *   local-state patches from the model         -> `anymcpapp_set_state` result view writes them to
 *                                                 localStorage; the target view applies them
 *   host theme / style variables               -> document
 */
import { applyDocumentTheme, applyHostFonts, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { base64ToDataView, bytesToBase64, removeBuffers, putBuffers } from "./buffers.ts";
import { loadCss, loadModule, type LoadMethod } from "./loader.ts";
import { loadLocalState, pruneLocalState, saveLocalState, sendLocalPatch, watchLocalPatches } from "./local.ts";
import { McpModel, type ModelTransport } from "./model.ts";
import { appToolDescriptions, appToolNames, validatePatch } from "./describe.ts";
import {
  COMM_TOOL,
  INVOKE_TOOL,
  LOCAL_PATCH_KEY,
  PROTOCOL_VERSION,
  RESULT_KEY,
  type CommData,
  type CommToolArgs,
  type CommToolResult,
  type InvokeToolArgs,
  type InvokeToolResult,
  type LocalPatchPayload,
  type WidgetPayload,
} from "./protocol.ts";
import { MountedWidget, resolveWidget, type ServerCommands } from "./widget.ts";

/** Push socket messages (see `push_url` in protocol.ts). */
const PUSH_PING = "ping";
const PUSH_PONG = "pong";
const PUSH_PING_MS = 30_000;
/** Consecutive failed connections (never opened, or dropped) before the view sticks to polling. */
const PUSH_MAX_FAILURES = 5;

/** The subset of `App` from @modelcontextprotocol/ext-apps that the runtime uses (eases testing). */
export interface AppLike {
  ontoolresult: ((result: any) => void) | undefined;
  onhostcontextchanged: ((ctx: any) => void) | undefined;
  onteardown: ((...args: any[]) => any) | undefined;
  connect(): Promise<void>;
  callServerTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<any>;
  updateModelContext(params: { content?: any[]; structuredContent?: Record<string, unknown> }): Promise<unknown>;
  getHostContext(): any;
  getHostCapabilities(): any;
  /** App-provided tools (MCP Apps draft); the App must declare the `tools` capability. */
  oncalltool?: ((params: { name: string; arguments?: Record<string, unknown> }, extra?: any) => Promise<any>) | undefined;
  onlisttools?: ((params?: any, extra?: any) => Promise<{ tools: any[] }>) | undefined;
  sendToolListChanged?(params?: any): Promise<void>;
}

export interface RuntimeOptions {
  root: HTMLElement;
  app: AppLike;
  /** Delay before mirroring state into the model context (ms). */
  modelContextDebounceMs?: number;
  /** Max characters of JSON state sent to the model context. */
  modelContextMaxChars?: number;
  /** Module loader (override in tests). */
  loadModule?: typeof loadModule;
  /**
   * Backend widgets: how long to wait for the server's current state before the first render (ms).
   * Past it the widget renders with the tool result's state and updates when the answer arrives.
   */
  hydrateTimeoutMs?: number;
}

export type RuntimeStatus = "waiting" | "loading" | "ready" | "error";

export interface RuntimeState {
  status: RuntimeStatus;
  widget?: string;
  instance?: string;
  loadMethod?: LoadMethod;
  error?: string;
  model?: McpModel;
}

function textOf(result: any): string {
  return (result?.content ?? [])
    .filter((c: any) => c?.type === "text")
    .map((c: any) => c.text)
    .join("\n");
}

function applyHostContext(ctx: any): void {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

/** JSON-safe, binary-free view of a state object for the model context. */
function describeState(state: Record<string, unknown>): Record<string, unknown> {
  const { state: plain, buffer_paths } = removeBuffers(state);
  for (const path of buffer_paths) {
    let obj: any = plain;
    for (const key of path.slice(0, -1)) obj = obj?.[key];
    if (obj) obj[path[path.length - 1]] = "<binary>";
  }
  return plain;
}

export class AnyMcpAppRuntime {
  readonly state: RuntimeState = { status: "waiting" };
  #opts: Required<RuntimeOptions>;
  #mounted: MountedWidget | null = null;
  #payload: WidgetPayload | null = null;
  #contextTimer: ReturnType<typeof setTimeout> | null = null;
  #loading: Promise<void> = Promise.resolve();
  #syncTimer: ReturnType<typeof setTimeout> | null = null;
  #syncDelay = 0;
  #polling: object | null = null;
  #socket: WebSocket | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #pingTimer: ReturnType<typeof setInterval> | null = null;
  #unwatchLocal: (() => void) | null = null;

  constructor(options: RuntimeOptions) {
    this.#opts = { modelContextDebounceMs: 750, modelContextMaxChars: 8000, loadModule, hydrateTimeoutMs: 3000, ...options };
  }

  /** Register handlers and connect to the host. Handlers are set before connect() so no event is missed. */
  async start(): Promise<void> {
    const { app } = this.#opts;
    app.ontoolresult = (result) => {
      this.#loading = this.#loading.then(() => this.handleToolResult(result));
    };
    app.onhostcontextchanged = (ctx) => applyHostContext(ctx);
    if ("oncalltool" in app || "onlisttools" in app) {
      app.onlisttools = async () => ({ tools: this.appTools() });
      app.oncalltool = async (params) => this.callAppTool(params.name, params.arguments ?? {});
    }
    app.onteardown = async () => {
      this.#stopSync();
      await this.#mounted?.destroy();
      this.#mounted = null;
      return {};
    };
    await app.connect();
    applyHostContext(app.getHostContext());
  }

  /** Resolves once the most recent tool result has been handled. */
  whenIdle(): Promise<void> {
    return this.#loading;
  }

  async handleToolResult(result: any): Promise<void> {
    if (result?.isError) return this.#fail(`tool error: ${textOf(result) || "unknown error"}`);
    const patch = result?.structuredContent?.[LOCAL_PATCH_KEY] as LocalPatchPayload | undefined;
    if (patch) return this.#deliverLocalPatch(patch);
    const payload = result?.structuredContent?.[RESULT_KEY] as WidgetPayload | undefined;
    if (!payload) return this.#fail("tool result has no anymcpapp payload");
    if (payload.version !== PROTOCOL_VERSION) {
      console.warn(`[anymcpapp] protocol version mismatch: server ${payload.version}, runtime ${PROTOCOL_VERSION}`);
    }

    // Same instance again (e.g. the host re-sent the result): just sync state. With local state
    // the view's own state is newer than the result's, so keep it.
    if (this.#payload?.instance === payload.instance && this.state.model) {
      if (payload.backend === false && payload.local_state === true) return;
      const state = { ...payload.state };
      putBuffers(state, payload.buffer_paths, payload.buffers);
      this.state.model.applyRemote(state);
      return;
    }

    try {
      this.state.status = "loading";
      this.#stopSync();
      await this.#mounted?.destroy();
      this.#mounted = null;
      this.#payload = payload;

      const state = { ...payload.state };
      putBuffers(state, payload.buffer_paths, payload.buffers);
      const backend = payload.backend !== false;
      const python = backend && payload.python !== false;
      // Local state (frontend-only): start from this instance's saved state, if the browser kept it.
      const local = !backend && payload.local_state === true;
      let restored = false;
      if (local) {
        pruneLocalState();
        const saved = loadLocalState(payload.widget, payload.instance);
        if (saved) {
          Object.assign(state, saved);
          restored = true;
        }
      }
      const model = new McpModel(state, backend ? this.#transport(payload) : null, {
        onStateChange: (s) => {
          if (local) saveLocalState(payload.widget, payload.instance, s);
          this.#scheduleModelContext(s);
          if (payload.sync_interval_ms) this.#syncDelay = payload.sync_interval_ms; // active again: poll sooner
        },
        onError: (e) => console.error("[anymcpapp] backend round trip failed", e),
      });
      if (local) {
        // The model's `anymcpapp_set_state` patches, delivered by that tool's own view.
        this.#unwatchLocal = watchLocalPatches(payload.widget, payload.instance, (patch) => {
          if (!model.applyRemote(patch)) return;
          const s = model.snapshot();
          saveLocalState(payload.widget, payload.instance, s);
          this.#scheduleModelContext(s);
        });
      }

      // Hosts replay the widget tool's original result when the chat is reloaded, so
      // `payload.state` may be stale: fetch the stored state (in parallel with loading the
      // module) so the widget first renders with it. A late answer still applies as changes.
      const hydrated = backend ? this.#hydrate(model) : Promise.resolve();
      loadCss(payload.css, `anymcpapp-css-${payload.widget}`);
      const { module, method } = await this.#opts.loadModule(payload.esm);
      const def = await resolveWidget(module);
      await hydrated;

      const el = document.createElement("div");
      el.className = "anymcpapp-widget";
      this.#opts.root.replaceChildren(el);
      this.#mounted = await MountedWidget.mount(def, model, el, { backend: python, serverCommands: this.#serverCommands(payload) });

      Object.assign(this.state, {
        status: "ready",
        widget: payload.widget,
        instance: payload.instance,
        loadMethod: method,
        model,
        error: undefined,
      } satisfies RuntimeState);
      this.#opts.app.sendToolListChanged?.().catch(() => {}); // our app tools now exist
      if (backend) this.#startSync(payload, model);
      if (restored) this.#scheduleModelContext(model.snapshot()); // the model only knows the original state
    } catch (e) {
      this.#fail(e instanceof AggregateError ? `${e.message}: ${e.errors.map(String).join("; ")}` : String(e));
    }
  }

  /**
   * The view of a local-state `anymcpapp_set_state` result: hand the patch to the target
   * instance through localStorage (see local.ts) and show a one-line status instead of a widget.
   */
  async #deliverLocalPatch(patch: LocalPatchPayload): Promise<void> {
    this.#stopSync();
    await this.#mounted?.destroy();
    this.#mounted = null;
    this.#payload = null;
    const outcome = sendLocalPatch(patch.widget, patch.instance, patch.patch_id, patch.state ?? {});
    const keys = Object.keys(patch.state ?? {}).join(", ");
    const status = document.createElement("div");
    status.className = "anymcpapp-patch";
    status.dataset.outcome = outcome;
    status.textContent =
      outcome === "unavailable"
        ? `Could not change the ${patch.widget} widget: this browser view has no local storage.`
        : `Changed ${keys || "nothing"} in the ${patch.widget} widget.`;
    this.#opts.root.replaceChildren(status);
    Object.assign(this.state, { status: "ready", widget: patch.widget, instance: patch.instance, model: undefined, error: undefined });
    if (outcome === "unavailable") this.state.error = "local storage unavailable";
  }

  /** Full sync before mounting, waiting at most `hydrateTimeoutMs`. Never rejects (sync reports its own errors). */
  #hydrate(model: McpModel): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => (timer = setTimeout(resolve, this.#opts.hydrateTimeoutMs)));
    return Promise.race([model.sync({ full: true }).then(() => {}), timeout]).finally(() => clearTimeout(timer));
  }

  #transport(payload: WidgetPayload): ModelTransport {
    const call = async (args: CommToolArgs): Promise<CommToolResult> => {
      const result = await this.#opts.app.callServerTool({ name: COMM_TOOL, arguments: args as any });
      if (result?.isError) throw new Error(`${COMM_TOOL} failed: ${textOf(result)}`);
      return (result?.structuredContent ?? { messages: [] }) as CommToolResult;
    };
    return {
      send: async (data: CommData, buffers: string[]) => {
        const message = { data, buffers };
        let res = await call({ instance: payload.instance, message });
        if (res.unknown_instance) {
          // The server lost this instance (restart / another replica): restore it from our state.
          // Values in this message are already in the snapshot; resend it so custom messages arrive.
          const snap = removeBuffers(this.state.model?.snapshot() ?? payload.state);
          res = await call({
            instance: payload.instance,
            message,
            restore: { widget: payload.widget, ...snap },
          });
        }
        return res.messages ?? [];
      },
    };
  }

  /** `experimental.invoke` for the server's own commands (`payload.commands`), over INVOKE_TOOL. */
  #serverCommands(payload: WidgetPayload): ServerCommands | undefined {
    if (!payload.commands?.length) return undefined;
    return {
      names: new Set(payload.commands),
      call: async (name, msg, buffers) => {
        const args: InvokeToolArgs = {
          widget: payload.widget,
          instance: payload.instance,
          name,
          msg,
          buffers: buffers.map((b) => bytesToBase64(new Uint8Array(b.buffer, b.byteOffset, b.byteLength))),
        };
        const result = await this.#opts.app.callServerTool({ name: INVOKE_TOOL, arguments: args as any });
        if (result?.isError) throw new Error(`${INVOKE_TOOL} ${name} failed: ${textOf(result)}`);
        const out = (result?.structuredContent ?? {}) as Partial<InvokeToolResult>;
        return [out.response, (out.buffers ?? []).map(base64ToDataView)];
      },
    };
  }

  /** App-provided tools for the displayed widget (empty until one is ready). */
  appTools(): any[] {
    const payload = this.#payload;
    if (!payload || this.state.status !== "ready") return [];
    const names = appToolNames(payload.widget);
    const python = payload.backend !== false && payload.python !== false;
    const desc = appToolDescriptions(payload.widget, payload.instance, payload.state_schema, python);
    const schema = payload.state_schema ?? {};
    return [
      {
        name: names.get,
        title: `Read ${payload.widget} state`,
        description: desc.get,
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
      },
      {
        name: names.set,
        title: `Change ${payload.widget} state`,
        description: desc.set,
        inputSchema: {
          type: "object",
          properties: schema.properties ?? {},
          additionalProperties: schema.additionalProperties ?? true,
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      },
    ];
  }

  /** Handle a host call to one of `appTools()`. */
  async callAppTool(name: string, args: Record<string, unknown>): Promise<any> {
    const payload = this.#payload;
    const model = this.state.model;
    if (!payload || !model || this.state.status !== "ready") throw new Error(`no widget is ready (tool ${name})`);
    const names = appToolNames(payload.widget);
    const result = (verb: string) => {
      const state = describeState(model.snapshot());
      return {
        content: [{ type: "text", text: `${verb} the "${payload.widget}" widget (instance "${payload.instance}"). Current state: ${JSON.stringify(state)}` }],
        structuredContent: { widget: payload.widget, instance: payload.instance, state },
      };
    };
    if (name === names.get) {
      await model.flush();
      return result("Read");
    }
    if (name === names.set) {
      const errors = Object.keys(args).length ? validatePatch(args, payload.state_schema) : ["pass at least one state key to change"];
      if (errors.length) return { isError: true, content: [{ type: "text", text: `Not changed: ${errors.join("; ")}.` }] };
      model.setMany(args); // all keys first, then change events (as one Jupyter update message would)
      model.save_changes();
      await model.flush(); // backend: Python validators/observers have run and their changes are applied
      return result("Updated");
    }
    throw new Error(`unknown tool ${name}`);
  }

  /**
   * Pick up changes made outside the view (e.g. `anymcpapp_set_state`): over the server's push
   * socket when it offers one, polling otherwise and whenever the socket is down.
   */
  #startSync(payload: WidgetPayload, model: McpModel): void {
    if (payload.push_url && typeof WebSocket !== "undefined") this.#startPush(payload.push_url, payload, model);
    else this.#startPolling(payload, model);
  }

  /** Hold the push socket open, syncing on each ring; poll while it is down, give up after repeated failures. */
  #startPush(url: string, payload: WidgetPayload, model: McpModel): void {
    let failures = 0;
    const connect = () => {
      this.#reconnectTimer = null;
      if (this.state.model !== model) return;
      let ws: WebSocket;
      try {
        ws = new WebSocket(url);
      } catch (e) {
        console.warn("[anymcpapp] push socket unavailable, polling instead", e);
        this.#startPolling(payload, model);
        return;
      }
      this.#socket = ws;
      ws.onopen = () => {
        if (this.#socket !== ws) return;
        failures = 0;
        this.#stopPolling();
        this.#pingTimer = setInterval(() => ws.send(PUSH_PING), PUSH_PING_MS);
        void model.sync(); // anything that changed before we connected
      };
      ws.onmessage = (e) => {
        if (this.#socket === ws && e.data !== PUSH_PONG) void model.sync();
      };
      ws.onclose = () => {
        if (this.#socket !== ws) return; // closed by us
        this.#socket = null;
        this.#clearPing();
        if (this.state.model !== model) return;
        if (!this.#polling) this.#startPolling(payload, model);
        failures += 1;
        if (failures <= PUSH_MAX_FAILURES) this.#reconnectTimer = setTimeout(connect, Math.min(30_000, 1000 * 2 ** failures));
        else console.warn("[anymcpapp] push socket keeps failing, polling instead");
      };
    };
    connect();
  }

  #clearPing(): void {
    if (this.#pingTimer) clearInterval(this.#pingTimer);
    this.#pingTimer = null;
  }

  /** Poll the backend for changes made outside the view, backing off when idle. */
  #startPolling(payload: WidgetPayload, model: McpModel): void {
    const base = payload.sync_interval_ms;
    if (!base || base <= 0) return;
    const max = Math.max(base, 30_000);
    this.#stopPolling();
    const run = {}; // this polling run; stopping (or restarting) polling replaces it
    this.#polling = run;
    this.#syncDelay = base;
    const tick = async () => {
      if (this.#polling !== run || this.state.model !== model) return;
      if (typeof document === "undefined" || document.visibilityState !== "hidden") {
        const changed = await model.sync();
        this.#syncDelay = changed ? base : Math.min(max, Math.round(this.#syncDelay * 1.5));
      }
      // Stopped while that sync was in flight (teardown, or the push socket opened): stay stopped.
      if (this.#polling === run && this.state.model === model) this.#syncTimer = setTimeout(tick, this.#syncDelay);
    };
    this.#syncTimer = setTimeout(tick, this.#syncDelay);
  }

  #stopPolling(): void {
    if (this.#syncTimer) clearTimeout(this.#syncTimer);
    this.#syncTimer = null;
    this.#polling = null;
  }

  #stopSync(): void {
    this.#unwatchLocal?.();
    this.#unwatchLocal = null;
    this.#stopPolling();
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
    this.#clearPing();
    const ws = this.#socket;
    this.#socket = null; // before close(), so its close handler ignores it
    try {
      ws?.close();
    } catch {}
  }

  #scheduleModelContext(state: Record<string, unknown>): void {
    const payload = this.#payload;
    if (!payload || payload.model_context === false) return;
    if (!this.#opts.app.getHostCapabilities?.()?.updateModelContext) return;
    if (this.#contextTimer) clearTimeout(this.#contextTimer);
    this.#contextTimer = setTimeout(() => {
      const described = describeState(state);
      let json = JSON.stringify(described);
      if (json.length > this.#opts.modelContextMaxChars) json = `${json.slice(0, this.#opts.modelContextMaxChars)}… (truncated)`;
      this.#opts.app
        .updateModelContext({
          content: [
            {
              type: "text",
              text: `The user interacted with the "${payload.widget}" widget (instance ${payload.instance}). Its current state is: ${json}`,
            },
          ],
          structuredContent: { widget: payload.widget, instance: payload.instance, state: described },
        })
        .catch((e) => console.warn("[anymcpapp] updateModelContext failed", e));
    }, this.#opts.modelContextDebounceMs);
  }

  #fail(message: string): void {
    this.state.status = "error";
    this.state.error = message;
    console.error(`[anymcpapp] ${message}`);
    const box = document.createElement("pre");
    box.className = "anymcpapp-error";
    box.textContent = `anymcpapp: ${message}`;
    this.#opts.root.replaceChildren(box);
  }
}
