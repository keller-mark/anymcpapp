import { describe, expect, it, vi } from "vitest";
import { AnyMcpAppRuntime, type AppLike } from "../src/app.ts";
import { COMM_TOOL, PROTOCOL_VERSION, RESULT_KEY, type WidgetPayload } from "../src/protocol.ts";

const counterModule = {
  default: {
    render({ model, el }: any) {
      const btn = document.createElement("button");
      const label = () => `count is ${model.get("count")}`;
      btn.textContent = label();
      btn.addEventListener("click", () => {
        model.set("count", model.get("count") + 1);
        model.save_changes();
      });
      model.on("change:count", () => (btn.textContent = label()));
      el.appendChild(btn);
    },
  },
};

function payload(overrides: Partial<WidgetPayload> = {}): WidgetPayload {
  return {
    version: PROTOCOL_VERSION,
    widget: "counter",
    instance: "i1",
    esm: { text: "/* not evaluated in unit tests */" },
    css: { text: ".x{}" },
    state: { count: 1 },
    buffer_paths: [],
    buffers: [],
    ...overrides,
  };
}

function fakeApp(callServerTool: AppLike["callServerTool"] = async () => ({ structuredContent: { messages: [] } })) {
  const app: AppLike & { contexts: any[] } = {
    ontoolresult: undefined,
    onhostcontextchanged: undefined,
    onteardown: undefined,
    contexts: [],
    connect: vi.fn(async () => {}),
    callServerTool: vi.fn(callServerTool),
    updateModelContext: vi.fn(async (p) => {
      app.contexts.push(p);
      return {};
    }),
    getHostContext: () => ({ theme: "dark" }),
    getHostCapabilities: () => ({ updateModelContext: { text: {} } }),
  };
  return app;
}

async function started(app: AppLike) {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const runtime = new AnyMcpAppRuntime({
    root,
    app,
    modelContextDebounceMs: 0,
    loadModule: async () => ({ module: counterModule, method: "blob" }),
  });
  await runtime.start();
  return { runtime, root };
}

async function deliver(app: AppLike, runtime: AnyMcpAppRuntime, result: any) {
  app.ontoolresult!(result);
  await runtime.whenIdle();
}

describe("AnyMcpAppRuntime", () => {
  it("mounts the widget from a tool result and applies the host theme", async () => {
    const app = fakeApp();
    const { runtime, root } = await started(app);
    expect(document.documentElement.getAttribute("data-theme") ?? document.documentElement.style.colorScheme).toContain("dark");

    await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload() } });
    expect(runtime.state.status).toBe("ready");
    expect(runtime.state.loadMethod).toBe("blob");
    expect(root.querySelector("button")?.textContent).toBe("count is 1");
    expect(document.getElementById("anymcpapp-css-counter")?.textContent).toBe(".x{}");
  });

  it("sends save_changes to the comm tool, applies replies, and mirrors state to the model context", async () => {
    const app = fakeApp(async ({ arguments: args }: any) => ({
      structuredContent: {
        messages: [{ data: { method: "update", state: { count: args.message.data.state.count * 10 } }, buffers: [] }],
      },
    }));
    const { runtime, root } = await started(app);
    await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload() } });

    root.querySelector("button")!.click();
    await runtime.state.model!.flush();
    await new Promise((r) => setTimeout(r, 5));

    expect(app.callServerTool).toHaveBeenCalledWith({
      name: COMM_TOOL,
      arguments: { instance: "i1", message: { data: { method: "update", state: { count: 2 }, buffer_paths: [] }, buffers: [] } },
    });
    expect(root.querySelector("button")!.textContent).toBe("count is 20"); // server's reply applied
    const last = (app as any).contexts.at(-1);
    expect(last.structuredContent).toEqual({ widget: "counter", instance: "i1", state: { count: 20 } });
  });

  it("restores the instance on the server when it was lost", async () => {
    const calls: any[] = [];
    const app = fakeApp(async ({ arguments: args }: any) => {
      calls.push(args);
      return { structuredContent: args.restore ? { messages: [] } : { messages: [], unknown_instance: true } };
    });
    const { runtime, root } = await started(app);
    await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload() } });
    root.querySelector("button")!.click();
    await runtime.state.model!.flush();
    expect(calls).toHaveLength(2);
    expect(calls[1].restore).toEqual({ widget: "counter", state: { count: 2 }, buffer_paths: [], buffers: [] });
  });

  it("does not mirror state when the payload opts out", async () => {
    const app = fakeApp();
    const { runtime, root } = await started(app);
    await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload({ model_context: false }) } });
    root.querySelector("button")!.click();
    await runtime.state.model!.flush();
    await new Promise((r) => setTimeout(r, 5));
    expect(app.updateModelContext).not.toHaveBeenCalled();
  });

  it("re-delivery of the same instance syncs state instead of remounting", async () => {
    const app = fakeApp();
    const { runtime, root } = await started(app);
    await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload() } });
    const button = root.querySelector("button");
    await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload({ state: { count: 7 } }) } });
    expect(root.querySelector("button")).toBe(button);
    expect(button!.textContent).toBe("count is 7");
  });

  it("shows tool errors and missing payloads", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const app = fakeApp();
    const { runtime, root } = await started(app);
    await deliver(app, runtime, { isError: true, content: [{ type: "text", text: "bad args" }] });
    expect(runtime.state.status).toBe("error");
    expect(root.textContent).toContain("bad args");
    await deliver(app, runtime, { structuredContent: {} });
    expect(root.textContent).toContain("no anymcpapp payload");
  });
});

describe("AnyMcpAppRuntime (frontend-only payload)", () => {
  it("keeps state in the view, mirrors it to the model context, and never calls the server", async () => {
    const app = fakeApp();
    const { runtime, root } = await started(app);
    await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload({ backend: false }) } });
    root.querySelector("button")!.click();
    await runtime.state.model!.flush();
    await new Promise((r) => setTimeout(r, 5));
    expect(root.querySelector("button")!.textContent).toBe("count is 2");
    expect(app.callServerTool).not.toHaveBeenCalled();
    expect((app as any).contexts.at(-1).structuredContent.state).toEqual({ count: 2 });
  });
});
