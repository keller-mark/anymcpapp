// @vitest-environment node
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, describe, expect, it, vi } from "vitest";
import { LOCAL_PATCH_KEY, RESULT_KEY } from "../src/protocol.ts";
import { loadManifest, loadWidgetSpec, serveHttp } from "../src/server/node.ts";
import { createAnyMcpApp, SHARED_SCOPE, type AnyMcpAppOptions } from "../src/server/server.ts";
import { keyValueStore, memoryStore } from "../src/server/state.ts";
import type { WidgetDefinition } from "../src/server/widget.ts";

const RUNTIME = "/* runtime */ console.log('</script>');";
const COUNTER_ESM = `export default { render({ model, el }) { el.textContent = model.get("count"); } };`;

const dir = join(import.meta.dirname, ".tmp-server");
mkdirSync(dir, { recursive: true });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const counter: WidgetDefinition = {
  name: "counter",
  description: "A counter.",
  esm: { text: COUNTER_ESM },
  css: { text: "button{}" },
  inputSchema: {
    type: "object",
    properties: {
      count: { type: "integer", default: 0, description: "Starting count" },
      label: { type: "string" },
    },
    additionalProperties: false,
  },
};
const chart: WidgetDefinition = {
  name: "chart",
  esm: { text: `import * as d3 from "https://cdn.skypack.dev/d3@7";\nexport default { render() {} };` },
  csp: { connectDomains: ["https://data.example.org"] },
  modelContext: false,
};

const connect = (widgets: WidgetDefinition[], opts: Partial<AnyMcpAppOptions> = {}) => connectWith(widgets, opts);
async function connectWith(widgets: WidgetDefinition[], opts: Partial<AnyMcpAppOptions> = {}) {
  const app = createAnyMcpApp(widgets, { runtimeJs: RUNTIME, ...opts });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await app.createServer().connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  return { app, client };
}

describe("frontend-only server", () => {
  it("registers a tool + UI resource per widget", async () => {
    const { client } = await connect([counter, chart]);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["chart", "counter"]);
    const t = tools.find((t) => t.name === "counter")!;
    expect(t._meta).toMatchObject({ ui: { resourceUri: "ui://anymcpapp/counter.html" } });
    expect(t.description).toContain("A counter.");
    expect(t.inputSchema.properties).toHaveProperty("count");
    expect(tools.find((t) => t.name === "chart")!.description).not.toContain("reported to you");
  });

  it("echoes default-filled arguments as a frontend-only payload", async () => {
    const { client } = await connect([counter]);
    const res: any = await client.callTool({ name: "counter", arguments: { label: "hi" } });
    expect(res.isError).toBeFalsy();
    const p = res.structuredContent[RESULT_KEY];
    expect(p).toMatchObject({
      version: 1,
      widget: "counter",
      backend: false,
      model_context: true,
      esm: { text: COUNTER_ESM },
      css: { text: "button{}" },
      state: { count: 0, label: "hi" },
    });
    expect(res.content[0].text).toContain(p.instance);
    expect(p.sync_interval_ms).toBeUndefined();
    expect(res.content[0].text).toContain("otherwise call `counter` again with the full state");
  });

  it("merges initialState < schema defaults < arguments", async () => {
    const { client } = await connect([{ ...counter, initialState: { count: 9, _hidden: "x" } }]);
    const res: any = await client.callTool({ name: "counter", arguments: { label: "y" } });
    expect(res.structuredContent[RESULT_KEY].state).toEqual({ count: 0, _hidden: "x", label: "y" });
  });

  it("validates arguments against the widget's schema", async () => {
    const { client } = await connect([counter]);
    const res: any = await client.callTool({ name: "counter", arguments: { count: "many" } }).catch((e: Error) => ({
      isError: true,
      content: [{ type: "text", text: e.message }],
    }));
    expect(res.isError).toBe(true);
  });

  it("serves the runtime HTML with a CSP covering CDNs, import origins and declared domains", async () => {
    const { client } = await connect([counter, chart]);
    const read: any = await client.readResource({ uri: "ui://anymcpapp/chart.html" });
    const c = read.contents[0];
    expect(c.mimeType).toBe("text/html;profile=mcp-app");
    expect(c.text).toContain("console.log('<\\/script>')"); // escaped inside the inline module
    expect(c._meta.ui.csp.resourceDomains).toEqual(
      expect.arrayContaining(["https://esm.sh", "https://cdn.jsdelivr.net", "https://unpkg.com", "https://cdn.skypack.dev"]),
    );
    expect(c._meta.ui.csp.connectDomains).toContain("https://data.example.org");
    expect(c._meta.ui.csp.resourceDomains).not.toContain("https://data.example.org");
  });

  it("with publicUrl, serves inline assets by content hash, even from a fresh instance", async () => {
    const { client } = await connect([counter], { publicUrl: "https://w.example/" });
    const p: any = ((await client.callTool({ name: "counter", arguments: {} })) as any).structuredContent[RESULT_KEY];
    expect(p.esm.url).toMatch(/^https:\/\/w\.example\/anymcpapp\/assets\/[0-9a-f]{16}\.js$/);

    // A different app instance (as in another serverless isolate) can still serve it.
    const other = createAnyMcpApp([counter], { runtimeJs: RUNTIME, publicUrl: "https://w.example" });
    const res = await other.fetch(new Request(p.esm.url));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(COUNTER_ESM);
    expect(res.headers.get("content-type")).toContain("text/javascript");
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect((await other.fetch(new Request("https://w.example/anymcpapp/assets/nope.js"))).status).toBe(404);
  });

  it("answers CORS preflight and enforces allowed hosts", async () => {
    const app = createAnyMcpApp([counter], { runtimeJs: RUNTIME, allowedHosts: ["localhost"] });
    const pre = await app.fetch(new Request("http://localhost:3001/mcp", { method: "OPTIONS" }));
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("*");
    const bad = await app.fetch(new Request("http://evil.example/mcp", { method: "POST" }));
    expect(bad.status).toBe(403);
  });

  it("local state: asks frontend-only views to keep state in the browser; exclusive with server-side state", async () => {
    const { client } = await connectWith([counter], { localState: true });
    const res: any = await client.callTool({ name: "counter", arguments: { count: 2 } });
    expect(res.structuredContent[RESULT_KEY]).toMatchObject({ backend: false, local_state: true });
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["anymcpapp_set_state", "counter"]);
    const { client: plain } = await connectWith([counter], {});
    expect(((await plain.callTool({ name: "counter", arguments: {} })) as any).structuredContent[RESULT_KEY].local_state).toBeUndefined();
    expect(() => createAnyMcpApp([counter], { runtimeJs: "", localState: true, state: memoryStore() })).toThrow(/mutually exclusive/);
  });

  it("local state: anymcpapp_set_state validates the patch and hands it to a view of its own", async () => {
    const { client } = await connectWith([counter], { localState: true });
    const shown: any = await client.callTool({ name: "counter", arguments: { count: 2 } });
    const instance = shown.structuredContent[RESULT_KEY].instance;
    expect(shown.content[0].text).toContain("anymcpapp_set_state");
    const tool = (await client.listTools()).tools.find((t) => t.name === "anymcpapp_set_state")!;
    const uri = (tool._meta as any).ui.resourceUri;
    const html: any = await client.readResource({ uri });
    expect(html.contents[0].text).toContain("<script type=\"module\">");

    const res: any = await client.callTool({ name: "anymcpapp_set_state", arguments: { widget: "counter", instance, state: { count: 7 } } });
    expect(res.isError).toBeFalsy();
    const patch = res.structuredContent[LOCAL_PATCH_KEY];
    expect(patch).toMatchObject({ widget: "counter", instance, state: { count: 7 } });
    expect(patch.patch_id).toMatch(/^[0-9a-f]{32}$/);
    const again: any = await client.callTool({ name: "anymcpapp_set_state", arguments: { widget: "counter", instance, state: { count: 7 } } });
    expect(again.structuredContent[LOCAL_PATCH_KEY].patch_id).not.toBe(patch.patch_id);

    const bad = async (args: Record<string, unknown>) => ((await client.callTool({ name: "anymcpapp_set_state", arguments: args })) as any);
    expect((await bad({ widget: "counter", instance, state: { count: "x" } })).isError).toBe(true);
    expect((await bad({ widget: "counter", instance, state: {} })).isError).toBe(true);
    expect((await bad({ widget: "counter", instance: "nope", state: { count: 1 } })).isError).toBe(true);
  });

  it("rejects invalid definitions", () => {
    expect(() => createAnyMcpApp([{ ...counter, name: "bad name" }], { runtimeJs: "" })).toThrow(/invalid widget name/);
    expect(() => createAnyMcpApp([counter, counter], { runtimeJs: "" })).toThrow(/duplicate/);
  });

  it("keeps no state for anonymous HTTP callers by default", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const kv = new Map<string, string>();
    const store = keyValueStore({ get: async (k) => kv.get(k), put: async (k, v) => void kv.set(k, v) });
    const app = createAnyMcpApp([counter], { runtimeJs: RUNTIME, allowedHosts: ["127.0.0.1"], state: store });
    const server = await serveHttp(app, { host: "127.0.0.1", port: 0 });
    const { port } = server.address() as { port: number };
    try {
      const client = new Client({ name: "test", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(["counter"]); // no state tools
      expect(tools[0].description).not.toContain("anymcpapp_set_state");
      const res: any = await client.callTool({ name: "counter", arguments: { count: 5 } });
      expect(res.structuredContent[RESULT_KEY]).toMatchObject({ backend: false, state: { count: 5 } });
      expect(kv.size).toBe(0); // nothing stored
      await expect(
        client.callTool({ name: "anymcpapp_comm", arguments: { instance: "0".repeat(32), message: {} } }),
      ).rejects.toThrow(/not found/);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("server-side state is off for anonymous HTTP requests"));
      await client.close();
    } finally {
      server.close();
      warn.mockRestore();
    }
  });

  it("with allowSharedState (unsafe), anonymous HTTP callers share one scope, with a warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(() => createAnyMcpApp([counter], { runtimeJs: RUNTIME, allowSharedState: true })).toThrow(/needs server-side state/);
    const app = createAnyMcpApp([counter], { runtimeJs: RUNTIME, allowedHosts: ["127.0.0.1"], state: memoryStore(), allowSharedState: true });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("WARNING: allowSharedState is on"));
    warn.mockRestore();
    const server = await serveHttp(app, { host: "127.0.0.1", port: 0 });
    const { port } = server.address() as { port: number };
    try {
      const client = new Client({ name: "test", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
      const res: any = await client.callTool({ name: "counter", arguments: { count: 5 } });
      expect(res.structuredContent[RESULT_KEY].state).toEqual({ count: 5 });
      // Each HTTP request builds a fresh server: state must still be found by the next request
      // (the shared scope), including from a second client: this is exactly what makes it unsafe.
      const { instance } = res.structuredContent[RESULT_KEY];
      const other = new Client({ name: "other", version: "0" });
      await other.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
      const set: any = await other.callTool({ name: "anymcpapp_set_state", arguments: { instance, state: { count: 6 } } });
      expect(set.isError).toBeFalsy();
      const got: any = await client.callTool({ name: "anymcpapp_get_state", arguments: { instance } });
      expect(got.structuredContent.state).toEqual({ count: 6 });
      await other.close();
      await client.close();
    } finally {
      server.close();
    }
  });
});

describe("CLI widget specs", () => {
  it("loads manifests with paths relative to the manifest, re-reading files on each call", async () => {
    mkdirSync(join(dir, "w"), { recursive: true });
    writeFileSync(join(dir, "w", "counter.js"), "export default { render() {} }; // v1");
    writeFileSync(
      join(dir, "w", "counter.widget.json"),
      JSON.stringify({ name: "counter", esm: "./counter.js", css: "npm:pkg@1/dist/style.css", inputSchema: { type: "object" } }),
    );
    const def = loadManifest(join(dir, "w", "counter.widget.json"));
    expect(def.css).toEqual({ url: "https://cdn.jsdelivr.net/npm/pkg@1/dist/style.css" });
    const esm = def.esm as () => { text: string };
    expect(esm().text).toContain("v1");
    writeFileSync(join(dir, "w", "counter.js"), "export default { render() {} }; // v2");
    expect(esm().text).toContain("v2");
  });

  it("turns bare ESM files, URLs and npm specifiers into any-object widgets", () => {
    writeFileSync(join(dir, "my-widget.js"), COUNTER_ESM);
    const local = loadWidgetSpec(join(dir, "my-widget.js"));
    expect(local.name).toBe("my-widget");
    expect(local.inputSchema).toMatchObject({ type: "object", additionalProperties: true });
    expect(loadWidgetSpec("npm:@scope/pkg@2.0.0/dist/scatter.js")).toMatchObject({
      name: "scatter",
      esm: { url: "https://cdn.jsdelivr.net/npm/@scope/pkg@2.0.0/dist/scatter.js" },
    });
    expect(() => loadWidgetSpec(join(dir, "missing.js"))).toThrow(/file not found/);
  });
});

describe("server-side state (npx server)", () => {
  async function display(client: Client, args: Record<string, unknown> = {}) {
    const res: any = await client.callTool({ name: "counter", arguments: args });
    return res.structuredContent[RESULT_KEY];
  }
  const comm = async (client: Client, args: Record<string, unknown>) =>
    ((await client.callTool({ name: "anymcpapp_comm", arguments: args })) as any).structuredContent;
  const update = (state: Record<string, unknown>) => ({ data: { method: "update", state, buffer_paths: [] }, buffers: [] });
  const sync = { data: { method: "sync" }, buffers: [] };

  // Opt-in: every test here passes a store.
  const connect = (widgets: WidgetDefinition[], opts: Partial<AnyMcpAppOptions> = {}) =>
    connectWith(widgets, { state: memoryStore(), ...opts });

  it("when opted in: get/set tools, an app-only comm tool, and a backend payload", async () => {
    const { client } = await connect([counter]);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["anymcpapp_comm", "anymcpapp_get_state", "anymcpapp_set_state", "counter"]);
    expect(tools.find((t) => t.name === "anymcpapp_comm")!._meta).toMatchObject({ ui: { visibility: ["app"] } });
    const desc = tools.find((t) => t.name === "counter")!.description!;
    expect(desc).toContain("`anymcpapp_set_state`");
    expect(desc).not.toContain("Python");
    const p = await display(client);
    expect(p).toMatchObject({ backend: true, python: false, sync_interval_ms: 2000, state: { count: 0 } });
  });

  it("the model reads the user's changes and its changes reach the view on the next sync", async () => {
    const { client } = await connect([counter]);
    const { instance } = await display(client, { count: 4 });

    expect(await comm(client, { instance, message: update({ count: 5 }) })).toEqual({ messages: [] });
    const got: any = await client.callTool({ name: "anymcpapp_get_state", arguments: { instance } });
    expect(got.structuredContent.state).toEqual({ count: 5 });

    const set: any = await client.callTool({ name: "anymcpapp_set_state", arguments: { instance, state: { count: 6 } } });
    expect(set.isError).toBeFalsy();
    expect(set.structuredContent.state).toEqual({ count: 6 });
    expect(await comm(client, { instance, message: sync })).toEqual({ messages: [update({ count: 6 })] });
    expect(await comm(client, { instance, message: sync })).toEqual({ messages: [] }); // delivered once
  });

  it("a full sync returns the whole stored state (a view reloaded from the original tool result)", async () => {
    const { client } = await connect([counter]);
    const { instance } = await display(client, { count: 4 });
    await comm(client, { instance, message: update({ count: 5 }) }); // the user's change, then a page reload
    await client.callTool({ name: "anymcpapp_set_state", arguments: { instance, state: { label: "m" } } });
    const full = { data: { method: "sync", full: true }, buffers: [] };
    expect(await comm(client, { instance, message: full })).toEqual({ messages: [update({ count: 5, label: "m" })] });
    expect(await comm(client, { instance, message: sync })).toEqual({ messages: [] }); // pending delivered with it
  });

  it("a view update sent after the model's change wins for the keys it sets", async () => {
    const { client } = await connect([counter]);
    const { instance } = await display(client);
    await client.callTool({ name: "anymcpapp_set_state", arguments: { instance, state: { count: 6, label: "m" } } });
    expect(await comm(client, { instance, message: update({ count: 7 }) })).toEqual({ messages: [update({ label: "m" })] });
    const got: any = await client.callTool({ name: "anymcpapp_get_state", arguments: { instance } });
    expect(got.structuredContent.state).toEqual({ count: 7, label: "m" });
  });

  it("validates the model's changes against the schema", async () => {
    const { client } = await connect([counter]);
    const { instance } = await display(client);
    const call = (state: unknown) => client.callTool({ name: "anymcpapp_set_state", arguments: { instance, state } }) as any;
    expect((await call({ count: "six" })).content[0].text).toContain('"count" must be integer');
    expect((await call({ nope: 1 })).content[0].text).toContain('unknown key "nope"');
    expect((await call({})).isError).toBe(true);
    const missing: any = await client.callTool({ name: "anymcpapp_set_state", arguments: { instance: "x", state: { count: 1 } } });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain("unknown widget instance");
  });

  it("restores an instance it doesn't know from the view's snapshot (another serverless instance)", async () => {
    const { client } = await connect([counter]);
    const lost = "0123456789abcdef0123456789abcdef";
    expect(await comm(client, { instance: lost, message: sync })).toEqual({ messages: [], unknown_instance: true });
    const restore = { widget: "counter", state: { count: 3 }, buffer_paths: [], buffers: [] };
    expect(await comm(client, { instance: lost, message: sync, restore })).toEqual({ messages: [] });
    const got: any = await client.callTool({ name: "anymcpapp_get_state", arguments: { instance: lost } });
    expect(got.structuredContent.state).toEqual({ count: 3 });
  });

  it("keeps binary values, shown to the model as <binary>", async () => {
    const { client } = await connect([counter]);
    const { instance } = await display(client);
    const msg = { data: { method: "update", state: { blob: {} }, buffer_paths: [["blob", "data"]] }, buffers: ["AQID"] };
    await comm(client, { instance, message: msg });
    const got: any = await client.callTool({ name: "anymcpapp_get_state", arguments: { instance } });
    expect(got.structuredContent.state).toEqual({ count: 0, blob: { data: "<binary>" } });
  });

  it("shares state between app instances of one scope through a key-value store", async () => {
    const kv = new Map<string, string>();
    const store = keyValueStore({ get: async (k) => kv.get(k), put: async (k, v) => void kv.set(k, v) });
    const a = await connect([counter], { state: store, scope: () => "user-1" });
    const b = await connect([counter], { state: store, scope: () => "user-1" });
    const { instance } = await display(a.client);
    await b.client.callTool({ name: "anymcpapp_set_state", arguments: { instance, state: { count: 9 } } });
    expect(await comm(a.client, { instance, message: sync })).toEqual({ messages: [update({ count: 9 })] });
    expect([...kv.keys()]).toEqual([expect.stringMatching(new RegExp(`^anymcpapp:[0-9a-f]{32}:${instance}$`))]);
  });

  it("keeps each connection's widgets to itself, even with the instance id", async () => {
    const app = createAnyMcpApp([counter], { runtimeJs: RUNTIME, state: memoryStore() });
    const open = async () => {
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await app.createServer().connect(st);
      const client = new Client({ name: "test", version: "0" });
      await client.connect(ct);
      return client;
    };
    const mine = await open();
    const other = await open();
    const { instance } = await display(mine, { count: 4 });

    const read: any = await other.callTool({ name: "anymcpapp_get_state", arguments: { instance } });
    expect(read.isError).toBe(true);
    expect(read.content[0].text).toContain("unknown widget instance");
    const write: any = await other.callTool({ name: "anymcpapp_set_state", arguments: { instance, state: { count: 666 } } });
    expect(write.isError).toBe(true);
    expect(await comm(other, { instance, message: update({ count: 666 }) })).toEqual({ messages: [], unknown_instance: true });
    // A restore lands in the caller's own scope; the original is untouched.
    const restore = { widget: "counter", state: { count: 666 }, buffer_paths: [], buffers: [] };
    await comm(other, { instance, message: sync, restore });
    const got: any = await mine.callTool({ name: "anymcpapp_get_state", arguments: { instance } });
    expect(got.structuredContent.state).toEqual({ count: 4 });
    expect(await comm(mine, { instance, message: sync })).toEqual({ messages: [] });
  });

  it("scopes HTTP callers by their authenticated principal, or a custom scope", async () => {
    const { defaultScope } = await import("../src/server/server.ts");
    const req = new Request("https://w.example/mcp");
    const auth = (clientId: string, sub?: string) => ({ token: "t", clientId, scopes: [], extra: sub ? { sub } : undefined });
    expect(defaultScope({ era: "modern", requestInfo: req })).toBeUndefined(); // anonymous HTTP: no scope
    expect(defaultScope({ era: "modern", requestInfo: req }, { allowSharedState: true })).toBe(SHARED_SCOPE);
    expect(defaultScope({ era: "modern", requestInfo: req, authInfo: auth("c", "alice") })).not.toBe(
      defaultScope({ era: "modern", requestInfo: req, authInfo: auth("c", "bob") }),
    );
    expect(defaultScope(undefined)).not.toBe(defaultScope(undefined)); // each connection its own

    const store = memoryStore();
    const alice = await connect([counter], { state: store, scope: () => "alice" });
    const bob = await connect([counter], { state: store, scope: () => "bob" });
    const { instance } = await display(alice.client);
    const res: any = await bob.client.callTool({ name: "anymcpapp_get_state", arguments: { instance } });
    expect(res.isError).toBe(true);
  });

  it("never stores malformed instance ids", async () => {
    const kv = new Map<string, string>();
    const store = keyValueStore({ get: async (k) => kv.get(k), put: async (k, v) => void kv.set(k, v) });
    const { client } = await connect([counter], { state: store });
    const restore = { widget: "counter", state: {}, buffer_paths: [], buffers: [] };
    const res: any = await client.callTool({ name: "anymcpapp_comm", arguments: { instance: "../x", message: sync, restore } });
    expect(res.isError).toBe(true);
    expect(kv.size).toBe(0);
  });

  it("memoryStore evicts the least recently used instance", async () => {
    const store = memoryStore({ maxInstances: 2 });
    const rec = (n: number) => ({ widget: "w", state: { state: { n }, buffer_paths: [], buffers: [] }, pending: null });
    await store.set("a", rec(1));
    await store.set("b", rec(2));
    await store.get("a");
    await store.set("c", rec(3));
    expect(await store.get("b")).toBeUndefined();
    expect((await store.get("a"))!.state.state).toEqual({ n: 1 });
  });

  it("rejects widget names that clash with the state tools", () => {
    expect(() => createAnyMcpApp([{ ...counter, name: "anymcpapp_get_state" }], { runtimeJs: "", state: memoryStore() })).toThrow(/reserved/);
  });
});
