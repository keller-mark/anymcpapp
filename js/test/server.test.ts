// @vitest-environment node
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client, InMemoryTransport, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, describe, expect, it } from "vitest";
import { RESULT_KEY } from "../src/protocol.ts";
import { loadManifest, loadWidgetSpec, serveHttp } from "../src/server/node.ts";
import { createAnyMcpApp, type AnyMcpAppOptions } from "../src/server/server.ts";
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
