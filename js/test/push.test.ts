// @vitest-environment node
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { RESULT_KEY } from "../src/protocol.ts";
import { AnyMcpAppDurableObject, durableObjectPushHub, durableObjectStore } from "../src/server/cloudflare.ts";
import { memoryPushHub, type PushHub, type ServerSocket } from "../src/server/push.ts";
import { createAnyMcpApp, type AnyMcpAppOptions } from "../src/server/server.ts";
import { memoryStore } from "../src/server/state.ts";
import type { WidgetDefinition } from "../src/server/widget.ts";

const counter: WidgetDefinition = {
  name: "counter",
  esm: { text: "export default { render() {} };" },
  inputSchema: { type: "object", properties: { count: { type: "integer", default: 0 } } },
};

function fakeHub() {
  const notified: string[] = [];
  const accepted: string[] = [];
  const hub: PushHub = {
    accept: (_req, channel) => {
      accepted.push(channel);
      return new Response("upgraded");
    },
    notify: (channel) => {
      notified.push(channel);
    },
  };
  return { hub, notified, accepted };
}

async function connect(opts: Partial<AnyMcpAppOptions>) {
  const app = createAnyMcpApp([counter], { runtimeJs: "", state: memoryStore(), ...opts });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await app.createServer().connect(st);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(ct);
  return { app, client };
}

const display = async (client: Client) =>
  ((await client.callTool({ name: "counter", arguments: {} })) as any).structuredContent[RESULT_KEY];

/** An MCP JSON-RPC call over the app's HTTP handler. */
async function httpCall(app: { fetch(r: Request): Promise<Response> }, url: string, method: string, params: unknown) {
  const res = await app.fetch(
    new Request(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  const text = await res.text();
  const json = text.startsWith("{") ? JSON.parse(text) : JSON.parse(text.split("\n").find((l) => l.startsWith("data:"))!.slice(5));
  return json.result;
}

describe("push server", () => {
  it("needs server-side state", () => {
    expect(() => createAnyMcpApp([counter], { runtimeJs: "", push: fakeHub().hub })).toThrow(/needs server-side state/);
  });

  it("gives views a push URL under publicUrl, rings the channel on set_state, and allows it in the CSP", async () => {
    const { hub, notified } = fakeHub();
    const { client } = await connect({ push: hub, publicUrl: "https://w.example/api/" });
    const p = await display(client);
    expect(p.sync_interval_ms).toBe(2000); // the fallback while the socket is down
    const m = /^wss:\/\/w\.example\/api\/anymcpapp\/push\/([0-9a-f]{32})$/.exec(p.push_url);
    expect(m).not.toBeNull();
    expect(m![1]).not.toContain(p.instance);

    await client.callTool({ name: "anymcpapp_set_state", arguments: { instance: p.instance, state: { count: 3 } } });
    expect(notified).toEqual([m![1]]);
    const bad: any = await client.callTool({ name: "anymcpapp_set_state", arguments: { instance: p.instance, state: { count: "x" } } });
    expect(bad.isError).toBe(true);
    expect(notified).toHaveLength(1); // nothing changed, nothing rung

    const res: any = await client.readResource({ uri: "ui://anymcpapp/counter.html" });
    expect(res.contents[0]._meta.ui.csp.connectDomains).toContain("wss://w.example");
  });

  it("a failing hub does not fail set_state", async () => {
    const hub: PushHub = { accept: () => new Response(), notify: () => Promise.reject(new Error("down")) };
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { client } = await connect({ push: hub, publicUrl: "https://w.example" });
    const p = await display(client);
    const res: any = await client.callTool({ name: "anymcpapp_set_state", arguments: { instance: p.instance, state: { count: 3 } } });
    expect(res.isError).toBeFalsy();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("without publicUrl: no push URL over stdio, the request's own URL over HTTP", async () => {
    const { hub } = fakeHub();
    const { client, app } = await connect({ push: hub, scope: (ctx) => (ctx?.requestInfo ? "user-1" : undefined) });
    expect((await display(client)).push_url).toBeUndefined();

    const url = "http://127.0.0.1:3001/prefix/mcp";
    const result = await httpCall(app, url, "tools/call", { name: "counter", arguments: {} });
    expect(result.structuredContent[RESULT_KEY].push_url).toMatch(/^ws:\/\/127\.0\.0\.1:3001\/prefix\/anymcpapp\/push\/[0-9a-f]{32}$/);
    const read = await httpCall(app, url, "resources/read", { uri: "ui://anymcpapp/counter.html" });
    expect(read.contents[0]._meta.ui.csp.connectDomains).toContain("ws://127.0.0.1:3001");
  });

  it("gives anonymous HTTP callers no push socket (they have no state)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { hub } = fakeHub();
    const { app } = await connect({ push: hub });
    const url = "http://127.0.0.1:3001/mcp";
    const result = await httpCall(app, url, "tools/call", { name: "counter", arguments: {} });
    expect(result.structuredContent[RESULT_KEY]).toMatchObject({ backend: false });
    expect(result.structuredContent[RESULT_KEY].push_url).toBeUndefined();
    const read = await httpCall(app, url, "resources/read", { uri: "ui://anymcpapp/counter.html" });
    expect(read.contents[0]._meta.ui.csp.connectDomains).not.toContain("ws://127.0.0.1:3001");
    warn.mockRestore();
  });

  it("routes WebSocket upgrades to the hub, under any prefix", async () => {
    const { hub, accepted } = fakeHub();
    const { app } = await connect({ push: hub });
    const channel = "ab".repeat(16);
    const ws = (path: string, upgrade = true) =>
      app.fetch(new Request(`https://w.example${path}`, { headers: upgrade ? { upgrade: "websocket" } : {} }));
    expect(await (await ws(`/api/anymcpapp/push/${channel}`)).text()).toBe("upgraded");
    expect(accepted).toEqual([channel]);
    expect((await ws(`/anymcpapp/push/${channel}`, false)).status).toBe(426);
    expect((await ws("/anymcpapp/push/not-a-channel")).status).toBe(404);

    const { app: noPush } = await connect({});
    expect((await noPush.fetch(new Request(`https://w.example/anymcpapp/push/${channel}`, { headers: { upgrade: "websocket" } }))).status).toBe(404);
  });
});

class FakeSocket implements ServerSocket {
  sent: string[] = [];
  #listeners = new Map<string, ((e: any) => void)[]>();
  send(data: string) {
    this.sent.push(data);
  }
  addEventListener(type: string, fn: (e: any) => void) {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), fn]);
  }
  emit(type: string, e: any = {}) {
    for (const fn of this.#listeners.get(type) ?? []) fn(e);
  }
}

describe("memoryPushHub", () => {
  function hub(broadcastChannel: string | false = false) {
    const sockets: FakeSocket[] = [];
    const h = memoryPushHub({
      broadcastChannel,
      upgrade: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return { socket, response: new Response("101") };
      },
    });
    return { h, sockets };
  }
  const a = "a".repeat(32);
  const b = "b".repeat(32);

  it("rings the sockets of a channel, answers pings, and forgets closed sockets", async () => {
    const { h, sockets } = hub();
    await h.accept(new Request("https://x/"), a);
    await h.accept(new Request("https://x/"), a);
    await h.accept(new Request("https://x/"), b);
    await h.notify(a);
    expect(sockets.map((s) => s.sent)).toEqual([["sync"], ["sync"], []]);
    sockets[0].emit("message", { data: "ping" });
    expect(sockets[0].sent).toEqual(["sync", "pong"]);
    sockets[1].emit("close");
    await h.notify(a);
    expect(sockets[1].sent).toEqual(["sync"]);
    expect(sockets[0].sent).toEqual(["sync", "pong", "sync"]);
  });

  it("relays notifications to other isolates over a BroadcastChannel", async () => {
    const name = `anymcpapp-test-${Math.random()}`;
    const one = hub(name);
    const two = hub(name);
    await two.h.accept(new Request("https://x/"), a);
    await one.h.notify(a); // a set_state on another isolate
    await vi.waitFor(() => expect(two.sockets[0].sent).toEqual(["sync"]));
  });

  it("without an upgrade function off Deno, says what is missing", () => {
    expect(() => memoryPushHub().accept(new Request("https://x/"), a)).toThrow(/pass `upgrade`/);
  });
});

describe("Cloudflare Durable Objects", () => {
  /** A namespace of real AnyMcpAppDurableObject instances with in-memory storage and alarms. */
  function namespace() {
    const objects = new Map<string, { obj: AnyMcpAppDurableObject; data: Map<string, unknown>; alarm: number | null; sockets: any[] }>();
    const ns = {
      idFromName: (name: string) => name,
      get(name: string) {
        let o = objects.get(name);
        if (!o) {
          const data = new Map<string, unknown>();
          const entry: any = { data, alarm: null, sockets: [] };
          entry.obj = new AnyMcpAppDurableObject({
            storage: {
              get: async (k: string) => structuredClone(data.get(k)),
              put: async (k: string, v: unknown) => void data.set(k, structuredClone(v)),
              deleteAll: async () => data.clear(),
              setAlarm: async (t: number) => void (entry.alarm = t),
            },
            acceptWebSocket: (ws: any) => entry.sockets.push(ws),
            getWebSockets: () => entry.sockets,
          });
          objects.set(name, (o = entry));
        }
        return { fetch: (input: Request | string, init?: RequestInit) => o!.obj.fetch(typeof input === "string" ? new Request(input, init) : input) };
      },
    };
    return { ns, objects };
  }

  it("durableObjectStore keeps each record in its own object, expiring it by alarm", async () => {
    const { ns, objects } = namespace();
    const store = durableObjectStore(ns, { ttlSeconds: 60 });
    expect(await store.get("s:i1")).toBeUndefined();
    const record = { widget: "counter", state: { state: { count: 1 }, buffer_paths: [], buffers: [] }, pending: null };
    const before = Date.now();
    await store.set("s:i1", record);
    expect(await store.get("s:i1")).toEqual(record);
    expect(await store.get("s:i2")).toBeUndefined();
    const o = objects.get("state:s:i1")!;
    expect(o.alarm).toBeGreaterThanOrEqual(before + 60_000);
    await o.obj.alarm();
    expect(await store.get("s:i1")).toBeUndefined();
  });

  it("serves an app's state and push end to end", async () => {
    const { ns, objects } = namespace();
    const g = globalThis as any;
    const client = { side: "client" };
    const server = { sent: [] as string[], send(d: string) { this.sent.push(d); } };
    g.WebSocketPair = function () {
      return { 0: client, 1: server };
    };
    const OrigResponse = Response;
    // Node's Response rejects status 101; workerd allows it for WebSocket upgrades.
    g.Response = class extends OrigResponse {
      constructor(body: any, init?: any) {
        super(body, init?.status === 101 ? { ...init, status: 200 } : init);
        if (init?.webSocket) (this as any).webSocket = init.webSocket;
      }
      static json = OrigResponse.json;
    };
    try {
      const { client: mcp, app } = await connect({ state: durableObjectStore(ns), push: durableObjectPushHub(ns), publicUrl: "https://w.example" });
      const p = await display(mcp);
      const path = new URL(p.push_url).pathname;
      const res: any = await app.fetch(new Request(`https://w.example${path}`, { headers: { upgrade: "websocket" } }));
      expect(res.webSocket).toBe(client);
      await mcp.callTool({ name: "anymcpapp_set_state", arguments: { instance: p.instance, state: { count: 5 } } });
      expect(server.sent).toEqual(["sync"]);
      expect([...objects.keys()].map((k) => k.split(":")[0]).sort()).toEqual(["push", "state"]);
      const got: any = await mcp.callTool({ name: "anymcpapp_get_state", arguments: { instance: p.instance } });
      expect(got.structuredContent.state).toEqual({ count: 5 });
    } finally {
      g.Response = OrigResponse;
      delete g.WebSocketPair;
    }
  });

  it("asks the runtime to answer pings, and 404s anything else", async () => {
    const g = globalThis as any;
    g.WebSocketRequestResponsePair = class {
      constructor(public request: string, public response: string) {}
    };
    try {
      let auto: any;
      const obj = new AnyMcpAppDurableObject({ setWebSocketAutoResponse: (pair: any) => (auto = pair) } as any);
      expect(auto).toMatchObject({ request: "ping", response: "pong" });
      expect((await obj.fetch(new Request("https://x/elsewhere"))).status).toBe(404);
    } finally {
      delete g.WebSocketRequestResponsePair;
    }
  });
});
