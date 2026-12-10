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
    // Mounting syncs in full; the server doesn't know the instance, so the view restores it.
    expect(calls).toHaveLength(2);
    expect(calls[0].message.data).toEqual({ method: "sync", full: true });
    expect(calls[1].restore).toEqual({ widget: "counter", state: { count: 1 }, buffer_paths: [], buffers: [] });
    root.querySelector("button")!.click();
    await runtime.state.model!.flush();
    expect(calls).toHaveLength(4);
    expect(calls[3].restore).toEqual({ widget: "counter", state: { count: 2 }, buffer_paths: [], buffers: [] });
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

describe("app-provided state tools", () => {
  const schema = {
    type: "object",
    properties: { count: { type: "integer", default: 0, description: "Clicks" }, mode: { enum: ["a", "b"] } },
    additionalProperties: false,
  };
  function toolApp(callServerTool?: AppLike["callServerTool"]) {
    const app = fakeApp(callServerTool) as ReturnType<typeof fakeApp> & Required<Pick<AppLike, "oncalltool" | "onlisttools">>;
    Object.assign(app, { oncalltool: undefined, onlisttools: undefined, sendToolListChanged: vi.fn(async () => {}) });
    return app;
  }

  it("lists <widget>_get_state / _set_state once a widget is ready, describing the state keys", async () => {
    const app = toolApp();
    const { runtime } = await started(app);
    expect((await app.onlisttools!()).tools).toEqual([]);
    await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload({ backend: false, state_schema: schema }) } });
    expect(app.sendToolListChanged).toHaveBeenCalled();
    const { tools } = await app.onlisttools!();
    expect(tools.map((t: any) => t.name)).toEqual(["counter_get_state", "counter_set_state"]);
    expect(tools[0].annotations.readOnlyHint).toBe(true);
    expect(tools[1].description).toContain('instance "i1"');
    expect(tools[1].description).toContain("- count (integer, default 0): Clicks");
    expect(tools[1].description).toContain('- mode (one of "a", "b")');
    expect(tools[1].inputSchema).toEqual({ type: "object", properties: schema.properties, additionalProperties: false });
  });

  it("get/set act on the live widget (frontend-only): the view re-renders and the model context updates", async () => {
    const app = toolApp();
    const { runtime, root } = await started(app);
    await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload({ backend: false, state_schema: schema }) } });

    const got = await app.oncalltool!({ name: "counter_get_state", arguments: {} });
    expect(got.structuredContent).toEqual({ widget: "counter", instance: "i1", state: { count: 1 } });

    const set = await app.oncalltool!({ name: "counter_set_state", arguments: { count: 42 } });
    expect(set.isError).toBeUndefined();
    expect(set.structuredContent.state).toEqual({ count: 42 });
    expect(root.querySelector("button")?.textContent).toBe("count is 42");
    await new Promise((r) => setTimeout(r, 5));
    expect(app.contexts.at(-1).structuredContent.state).toEqual({ count: 42 });
    expect(app.callServerTool).not.toHaveBeenCalled();
  });

  it("applies all keys before change events fire (listeners see a consistent state)", async () => {
    const app = toolApp();
    const { runtime } = await started(app);
    await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload({ backend: false, state: { count: 1, label: "a" } }) } });
    const seen: string[] = [];
    runtime.state.model!.on("change:count", (m: any) => seen.push(`${m.get("label")}:${m.get("count")}`));
    await app.oncalltool!({ name: "counter_set_state", arguments: { count: 2, label: "b" } });
    expect(seen).toEqual(["b:2"]);
  });

  it("rejects unknown keys, wrong types, bad enum values and empty patches without changing state", async () => {
    const app = toolApp();
    const { runtime } = await started(app);
    await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload({ backend: false, state_schema: schema }) } });
    for (const [args, msg] of [
      [{ nope: 1 }, /unknown key "nope" \(known: count, mode\)/],
      [{ count: 1.5 }, /"count" must be integer/],
      [{ mode: "c" }, /"mode" must be one of "a", "b"/],
      [{}, /at least one/],
    ] as const) {
      const res = await app.oncalltool!({ name: "counter_set_state", arguments: args as any });
      expect(res.isError).toBe(true);
      expect(res.content[0].text).toMatch(msg);
    }
    expect(runtime.state.model!.get("count")).toBe(1);
  });

  it("set waits for the backend, so the result includes what Python validators made of it", async () => {
    const app = toolApp(async ({ arguments: args }: any) => {
      const sent = args.message.data.state?.count;
      return { structuredContent: { messages: [{ data: { method: "update", state: { count: Math.min(sent, 100) } }, buffers: [] }] } };
    });
    const { runtime } = await started(app);
    await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload({ state_schema: schema }) } });
    const res = await app.oncalltool!({ name: "counter_set_state", arguments: { count: 500 } });
    expect(res.structuredContent.state).toEqual({ count: 100 });
  });
});

describe("backend sync", () => {
  it("polls with `sync` and applies changes made server-side, backing off when idle", async () => {
    vi.useFakeTimers();
    try {
      let pending: any[] = [{ data: { method: "update", state: { count: 7 } }, buffers: [] }];
      let hydrated = false;
      const app = fakeApp(async ({ arguments: args }: any) => {
        if (!hydrated) {
          hydrated = true; // the mount-time full sync comes first
          expect(args.message.data).toEqual({ method: "sync", full: true });
          return { structuredContent: { messages: [] } };
        }
        expect(args.message.data).toEqual({ method: "sync" });
        const out = pending;
        pending = [];
        return { structuredContent: { messages: out } };
      });
      const { runtime, root } = await started(app);
      await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload({ sync_interval_ms: 1000 }) } });
      expect(app.callServerTool).toHaveBeenCalledTimes(1); // mount-time full sync
      await vi.advanceTimersByTimeAsync(1000);
      expect(app.callServerTool).toHaveBeenCalledTimes(2);
      expect(root.querySelector("button")?.textContent).toBe("count is 7");
      await vi.advanceTimersByTimeAsync(1000); // changed last time: poll again at the base interval
      expect(app.callServerTool).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1000); // idle: next poll at 1500 ms
      expect(app.callServerTool).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(500);
      expect(app.callServerTool).toHaveBeenCalledTimes(4);
      await app.onteardown!();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(app.callServerTool).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders a replayed (stale) tool result with the server's current state", async () => {
    const app = fakeApp(async ({ arguments: args }: any) => {
      expect(args.message.data).toEqual({ method: "sync", full: true });
      return { structuredContent: { messages: [{ data: { method: "update", state: { count: 42 } }, buffers: [] }] } };
    });
    const { runtime, root } = await started(app);
    await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload() } });
    expect(root.querySelector("button")?.textContent).toBe("count is 42");
    await app.onteardown!();
  });

  it("does not wait forever for the server's state before rendering", async () => {
    vi.useFakeTimers();
    try {
      let answer!: (r: any) => void;
      const app = fakeApp(() => new Promise((r) => (answer = r)));
      const { runtime, root } = await started(app);
      const done = deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload() } });
      await vi.advanceTimersByTimeAsync(3000);
      await done;
      expect(root.querySelector("button")?.textContent).toBe("count is 1"); // rendered with the payload's state
      answer({ structuredContent: { messages: [{ data: { method: "update", state: { count: 42 } }, buffers: [] }] } });
      await vi.advanceTimersByTimeAsync(0);
      expect(root.querySelector("button")?.textContent).toBe("count is 42"); // late answer still applies
      await app.onteardown!();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not poll frontend-only widgets or when the server does not ask for it", async () => {
    vi.useFakeTimers();
    try {
      const app = fakeApp();
      const { runtime } = await started(app);
      await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload() } });
      await vi.advanceTimersByTimeAsync(60_000);
      await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload({ instance: "i2", backend: false, sync_interval_ms: 1000 }) } });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(app.callServerTool).toHaveBeenCalledTimes(1); // the backend widget's mount-time full sync only
      expect((app.callServerTool as any).mock.calls[0][0].arguments.message.data).toEqual({ method: "sync", full: true });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("push sync", () => {
  class FakeWebSocket {
    static all: FakeWebSocket[] = [];
    sent: string[] = [];
    closed = false;
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(public url: string) {
      FakeWebSocket.all.push(this);
    }
    send(d: string) {
      this.sent.push(d);
    }
    close() {
      this.closed = true;
      this.onclose?.();
    }
  }

  async function withFakes(fn: () => Promise<void>) {
    vi.useFakeTimers();
    const orig = globalThis.WebSocket;
    FakeWebSocket.all = [];
    (globalThis as any).WebSocket = FakeWebSocket;
    try {
      await fn();
    } finally {
      (globalThis as any).WebSocket = orig;
      vi.useRealTimers();
    }
  }

  const PUSH = "wss://w.example/anymcpapp/push/" + "c".repeat(32);

  it("syncs when the server rings, never polls while connected, and closes on teardown", () =>
    withFakes(async () => {
      let pending: any[] = [];
      const app = fakeApp(async () => {
        const out = pending;
        pending = [];
        return { structuredContent: { messages: out } };
      });
      const { runtime, root } = await started(app);
      await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload({ sync_interval_ms: 1000, push_url: PUSH }) } });
      const [ws] = FakeWebSocket.all;
      expect(ws.url).toBe(PUSH);
      ws.onopen!();
      await vi.advanceTimersByTimeAsync(0);
      expect(app.callServerTool).toHaveBeenCalledTimes(2); // catch-up sync on connect
      await vi.advanceTimersByTimeAsync(29_000);
      expect(app.callServerTool).toHaveBeenCalledTimes(2); // no polling

      pending = [{ data: { method: "update", state: { count: 9 } }, buffers: [] }];
      ws.onmessage!({ data: "sync" });
      await vi.advanceTimersByTimeAsync(0);
      expect(root.querySelector("button")?.textContent).toBe("count is 9");
      ws.onmessage!({ data: "pong" });
      await vi.advanceTimersByTimeAsync(1000);
      expect(app.callServerTool).toHaveBeenCalledTimes(3);
      expect(ws.sent).toEqual(["ping"]);

      await app.onteardown!();
      expect(ws.closed).toBe(true);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(FakeWebSocket.all).toHaveLength(1);
      expect(app.callServerTool).toHaveBeenCalledTimes(3);
    }));

  it("polls while the socket is down, reconnects, and stops polling once it is back", () =>
    withFakes(async () => {
      const app = fakeApp();
      const { runtime } = await started(app);
      await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload({ sync_interval_ms: 1000, push_url: PUSH }) } });
      FakeWebSocket.all[0].onclose!(); // never opened (e.g. blocked)
      await vi.advanceTimersByTimeAsync(1000);
      expect(app.callServerTool).toHaveBeenCalledTimes(2); // mount-time full sync, then polling
      await vi.advanceTimersByTimeAsync(1000); // reconnect after 2 s
      expect(FakeWebSocket.all).toHaveLength(2);
      FakeWebSocket.all[1].onopen!();
      await vi.advanceTimersByTimeAsync(0);
      const calls = (app.callServerTool as any).mock.calls.length;
      await vi.advanceTimersByTimeAsync(25_000);
      expect((app.callServerTool as any).mock.calls.length).toBe(calls);
      await app.onteardown!();
    }));

  it("gives up on a socket that keeps failing and keeps polling", () =>
    withFakes(async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const app = fakeApp();
      const { runtime } = await started(app);
      await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload({ sync_interval_ms: 1000, push_url: PUSH }) } });
      for (let i = 0; i < 10; i++) {
        FakeWebSocket.all.at(-1)!.onclose!();
        await vi.advanceTimersByTimeAsync(31_000);
      }
      expect(FakeWebSocket.all).toHaveLength(6); // first try + 5 reconnects
      const calls = (app.callServerTool as any).mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect((app.callServerTool as any).mock.calls.length).toBeGreaterThan(calls);
      await app.onteardown!();
      warn.mockRestore();
    }));
});

describe("server commands (experimental.invoke via anymcpapp_invoke)", () => {
  async function mountWithInvoke(p: Partial<WidgetPayload>, callServerTool: AppLike["callServerTool"]) {
    let experimental: any;
    const app = fakeApp(callServerTool);
    const root = document.createElement("div");
    const runtime = new AnyMcpAppRuntime({
      root,
      app,
      modelContextDebounceMs: 0,
      loadModule: async () => ({ module: { default: { render: (ctx: any) => void (experimental = ctx.experimental) } }, method: "blob" }),
    });
    await runtime.start();
    await deliver(app, runtime, { structuredContent: { [RESULT_KEY]: payload(p) } });
    return { app, experimental };
  }

  it("sends listed commands to the invoke tool, frontend-only, with buffers both ways", async () => {
    const { app, experimental } = await mountWithInvoke({ backend: false, commands: ["anymcpapp_fetch"] }, async () => ({
      structuredContent: { response: { results: [{ status: 200 }] }, buffers: ["AQID"] },
    }));
    const [response, buffers] = await experimental.invoke("anymcpapp_fetch", { requests: [{ url: "https://x.org/a" }] }, {
      buffers: [new DataView(new Uint8Array([9]).buffer)],
    });
    expect(response).toEqual({ results: [{ status: 200 }] });
    expect([...new Uint8Array(buffers[0].buffer)]).toEqual([1, 2, 3]);
    expect(app.callServerTool).toHaveBeenCalledWith({
      name: "anymcpapp_invoke",
      arguments: { widget: "counter", instance: "i1", name: "anymcpapp_fetch", msg: { requests: [{ url: "https://x.org/a" }] }, buffers: ["CQ=="] },
    });
  });

  it("rejects on tool errors, and fails fast for commands nothing answers", async () => {
    const { experimental } = await mountWithInvoke({ backend: false, commands: ["anymcpapp_fetch"] }, async () => ({
      isError: true,
      content: [{ type: "text", text: "nope" }],
    }));
    await expect(experimental.invoke("anymcpapp_fetch", {})).rejects.toThrow(/nope/);
    await expect(experimental.invoke("other", {})).rejects.toThrow(/no backend answers/);
  });

  it("without commands, a frontend-only widget's invoke rejects without calling the server", async () => {
    const { app, experimental } = await mountWithInvoke({ backend: false }, async () => ({}));
    await expect(experimental.invoke("anymcpapp_fetch", {})).rejects.toThrow(/no backend answers/);
    expect(app.callServerTool).not.toHaveBeenCalled();
  });
});
