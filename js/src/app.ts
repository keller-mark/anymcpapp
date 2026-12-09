/**
 * Glue between the MCP Apps `App` (host bridge) and an AFM widget:
 *   tool result (structuredContent.anymcpapp) -> load ESM/CSS, build model, mount widget
 *   model.save_changes() / model.send()        -> app-only tool `anymcpapp_comm` on the server
 *   widget state                               -> ui/update-model-context (so the LLM can see it)
 *   host theme / style variables               -> document
 */
import { applyDocumentTheme, applyHostFonts, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { removeBuffers, putBuffers } from "./buffers.ts";
import { loadCss, loadModule, type LoadMethod } from "./loader.ts";
import { McpModel, type ModelTransport } from "./model.ts";
import {
  COMM_TOOL,
  PROTOCOL_VERSION,
  RESULT_KEY,
  type CommData,
  type CommToolArgs,
  type CommToolResult,
  type WidgetPayload,
} from "./protocol.ts";
import { MountedWidget, resolveWidget } from "./widget.ts";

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

  constructor(options: RuntimeOptions) {
    this.#opts = { modelContextDebounceMs: 750, modelContextMaxChars: 8000, loadModule, ...options };
  }

  /** Register handlers and connect to the host. Handlers are set before connect() so no event is missed. */
  async start(): Promise<void> {
    const { app } = this.#opts;
    app.ontoolresult = (result) => {
      this.#loading = this.#loading.then(() => this.handleToolResult(result));
    };
    app.onhostcontextchanged = (ctx) => applyHostContext(ctx);
    app.onteardown = async () => {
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
    const payload = result?.structuredContent?.[RESULT_KEY] as WidgetPayload | undefined;
    if (!payload) return this.#fail("tool result has no anymcpapp payload");
    if (payload.version !== PROTOCOL_VERSION) {
      console.warn(`[anymcpapp] protocol version mismatch: server ${payload.version}, runtime ${PROTOCOL_VERSION}`);
    }

    // Same instance again (e.g. the host re-sent the result): just sync state.
    if (this.#payload?.instance === payload.instance && this.state.model) {
      const state = { ...payload.state };
      putBuffers(state, payload.buffer_paths, payload.buffers);
      this.state.model.applyRemote(state);
      return;
    }

    try {
      this.state.status = "loading";
      await this.#mounted?.destroy();
      this.#mounted = null;
      this.#payload = payload;

      const state = { ...payload.state };
      putBuffers(state, payload.buffer_paths, payload.buffers);
      const backend = payload.backend !== false;
      const model = new McpModel(state, backend ? this.#transport(payload) : null, {
        onStateChange: (s) => this.#scheduleModelContext(s),
        onError: (e) => console.error("[anymcpapp] backend round trip failed", e),
      });

      loadCss(payload.css, `anymcpapp-css-${payload.widget}`);
      const { module, method } = await this.#opts.loadModule(payload.esm);
      const def = await resolveWidget(module);

      const el = document.createElement("div");
      el.className = "anymcpapp-widget";
      this.#opts.root.replaceChildren(el);
      this.#mounted = await MountedWidget.mount(def, model, el, { backend });

      Object.assign(this.state, {
        status: "ready",
        widget: payload.widget,
        instance: payload.instance,
        loadMethod: method,
        model,
        error: undefined,
      } satisfies RuntimeState);
    } catch (e) {
      this.#fail(e instanceof AggregateError ? `${e.message}: ${e.errors.map(String).join("; ")}` : String(e));
    }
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
