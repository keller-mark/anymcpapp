// @vitest-environment node
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, describe, expect, it } from "vitest";
import { RESULT_KEY } from "../src/protocol.ts";
import { loadManifest, loadWidgetSpec, serveHttp } from "../src/server/node.ts";
import { createAnyMcpApp, type AnyMcpAppOptions } from "../src/server/server.ts";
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

async function connect(widgets: WidgetDefinition[], opts: Partial<AnyMcpAppOptions> = {}) {
  const app = createAnyMcpApp(widgets, { runtimeJs: RUNTIME, ...opts });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await app.createServer().connect(serverTransport);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientTransport);
  return { app, client };
}

describe("frontend-only server", () => {
  it("registers a tool + UI resource per widget", async () => {
    const { client } = await connect([counter, chart], { state: false });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["chart", "counter"]);
    const t = tools.find((t) => t.name === "counter")!;
    expect(t._meta).toMatchObject({ ui: { resourceUri: "ui://anymcpapp/counter.html" } });
    expect(t.description).toContain("A counter.");
    expect(t.inputSchema.properties).toHaveProperty("count");
    expect(tools.find((t) => t.name === "chart")!.description).not.toContain("reported to you");
  });

  it("echoes default-filled arguments as a frontend-only payload", async () => {
    const { client } = await connect([counter], { state: false });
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

  it("rejects invalid definitions", () => {
    expect(() => createAnyMcpApp([{ ...counter, name: "bad name" }], { runtimeJs: "" })).toThrow(/invalid widget name/);
    expect(() => createAnyMcpApp([counter, counter], { runtimeJs: "" })).toThrow(/duplicate/);
  });

  it("works over Streamable HTTP through the Node adapter", async () => {
    const app = createAnyMcpApp([counter], { runtimeJs: RUNTIME, allowedHosts: ["127.0.0.1"] });
    const server = await serveHttp(app, { host: "127.0.0.1", port: 0 });
    const { port } = server.address() as { port: number };
    try {
      const client = new Client({ name: "test", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
      const res: any = await client.callTool({ name: "counter", arguments: { count: 5 } });
      expect(res.structuredContent[RESULT_KEY].state).toEqual({ count: 5 });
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

  it("is on by default: get/set tools, an app-only comm tool, and a backend payload", async () => {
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
    expect(await comm(client, { instance: "lost", message: sync })).toEqual({ messages: [], unknown_instance: true });
    const restore = { widget: "counter", state: { count: 3 }, buffer_paths: [], buffers: [] };
    expect(await comm(client, { instance: "lost", message: sync, restore })).toEqual({ messages: [] });
    const got: any = await client.callTool({ name: "anymcpapp_get_state", arguments: { instance: "lost" } });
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

  it("shares state between app instances through a key-value store", async () => {
    const kv = new Map<string, string>();
    const store = keyValueStore({ get: async (k) => kv.get(k), put: async (k, v) => void kv.set(k, v) });
    const a = await connect([counter], { state: store });
    const b = await connect([counter], { state: store });
    const { instance } = await display(a.client);
    await b.client.callTool({ name: "anymcpapp_set_state", arguments: { instance, state: { count: 9 } } });
    expect(await comm(a.client, { instance, message: sync })).toEqual({ messages: [update({ count: 9 })] });
    expect([...kv.keys()]).toEqual([`anymcpapp:${instance}`]);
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
    expect(() => createAnyMcpApp([{ ...counter, name: "anymcpapp_get_state" }], { runtimeJs: "" })).toThrow(/reserved/);
  });
});
