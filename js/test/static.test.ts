// @vitest-environment node
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RESULT_KEY } from "../src/protocol.ts";
import { loadWidgets } from "../src/server/node.ts";
import { createAnyMcpApp } from "../src/server/server.ts";
import { clientConfigs, exportStatic } from "../src/server/static.ts";

const dir = join(import.meta.dirname, ".tmp-static");
rmSync(dir, { recursive: true, force: true });
mkdirSync(join(dir, "src"), { recursive: true });

const ESM = 'import * as d3 from "https://cdn.skypack.dev/d3@7";\nexport default { render({ el }) { el.textContent = "hi"; } };\n';
writeFileSync(join(dir, "src/chart.js"), ESM);
writeFileSync(join(dir, "src/chart.css"), ".chart { color: red; }\n");
writeFileSync(
  join(dir, "src/chart.widget.json"),
  JSON.stringify({
    name: "chart",
    description: "A <chart>.",
    esm: "./chart.js",
    css: "./chart.css",
    inputSchema: { type: "object", properties: { n: { type: "integer", default: 3 } } },
  }),
);
writeFileSync(join(dir, "src/remote.widget.json"), JSON.stringify({ name: "remote", esm: "npm:some-widget@1.0.0/dist/index.js" }));

const site = join(dir, "site");
let server: Server;
let base = "";
let requests: string[] = [];

beforeAll(async () => {
  await exportStatic({ specs: [join(dir, "src")], out: site, name: "My Charts" });
  // A static host like GitHub Pages: GET files with CORS, nothing else.
  server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const path = normalize(join(site, decodeURIComponent(new URL(req.url!, "http://x").pathname)));
    if (req.method !== "GET" || !path.startsWith(site) || !existsSync(path)) return res.writeHead(req.method === "GET" ? 404 : 405).end();
    const type = { ".json": "application/json", ".js": "text/javascript", ".css": "text/css", ".html": "text/html" }[extname(path)];
    res.writeHead(200, { "Content-Type": type ?? "application/octet-stream", "Access-Control-Allow-Origin": "*" }).end(readFileSync(path));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("static export", () => {
  it("writes widget files, an index, and a landing page", () => {
    for (const f of ["chart.js", "chart.css", "chart.widget.json", "remote.widget.json", "widgets.json", "index.html", ".nojekyll"]) {
      expect(existsSync(join(site, f)), f).toBe(true);
    }
    expect(JSON.parse(readFileSync(join(site, "widgets.json"), "utf-8"))).toEqual({
      widgets: ["./chart.widget.json", "./remote.widget.json"],
    });
    const html = readFileSync(join(site, "index.html"), "utf-8");
    expect(html).toContain("<code>chart</code> — A &lt;chart&gt;.");
    expect(html).toContain("<title>my-charts: MCP App widgets</title>");
  });

  it("declares absolute imports of inlined ESM in the manifest CSP", () => {
    const m = JSON.parse(readFileSync(join(site, "chart.widget.json"), "utf-8"));
    expect(m.csp).toEqual({ resourceDomains: ["https://cdn.skypack.dev"], connectDomains: ["https://cdn.skypack.dev"] });
    expect(m.esm).toBe("./chart.js");
    expect(JSON.parse(readFileSync(join(site, "remote.widget.json"), "utf-8")).esm).toBe(
      "https://cdn.jsdelivr.net/npm/some-widget@1.0.0/dist/index.js",
    );
  });

  it("generates client configs for the index URL", () => {
    const c = clientConfigs("my-charts", "https://you.github.io/charts/widgets.json");
    expect(Object.values(c)).toContain("claude mcp add my-charts -- npx -y anymcpapp https://you.github.io/charts/widgets.json");
    expect(JSON.parse(Object.values(c)[0])).toEqual({
      mcpServers: { "my-charts": { command: "npx", args: ["-y", "anymcpapp", "https://you.github.io/charts/widgets.json"] } },
    });
  });

  it("refuses to overwrite a non-empty directory", async () => {
    await expect(exportStatic({ specs: [join(dir, "src")], out: site })).rejects.toThrow(/not empty/);
  });
});

describe("remote manifests", () => {
  it("loads an index URL, resolving sources against it (delivered by URL)", async () => {
    const defs = await loadWidgets([`${base}/widgets.json`]);
    expect(defs.map((d) => d.name)).toEqual(["chart", "remote"]);
    expect(defs[0]).toMatchObject({
      description: "A <chart>.",
      esm: { url: `${base}/chart.js` },
      css: { url: `${base}/chart.css` },
      csp: { resourceDomains: ["https://cdn.skypack.dev"] },
    });
    expect(defs[1].esm).toEqual({ url: "https://cdn.jsdelivr.net/npm/some-widget@1.0.0/dist/index.js" });
  });

  it("loads a single manifest URL", async () => {
    const defs = await loadWidgets([`${base}/chart.widget.json`]);
    expect(defs.map((d) => d.name)).toEqual(["chart"]);
  });

  it("serves published widgets: payload by URL, CSP with the static host", async () => {
    const app = createAnyMcpApp(await loadWidgets([`${base}/widgets.json`]), { runtimeJs: "" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await app.createServer().connect(b);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(a);
    const result = await client.callTool({ name: "chart", arguments: {} });
    const payload = (result.structuredContent as any)[RESULT_KEY];
    expect(payload.esm).toEqual({ url: `${base}/chart.js` });
    expect(payload.state).toEqual({ n: 3 });
    const res = await client.readResource({ uri: "ui://anymcpapp/chart.html" });
    expect((res.contents[0]._meta as any).ui.csp.resourceDomains).toEqual(
      expect.arrayContaining([base, "https://cdn.skypack.dev", "https://esm.sh"]),
    );
  });

  it("reports unreachable or missing manifests clearly", async () => {
    await expect(loadWidgets([`${base}/nope.json`])).rejects.toThrow(/HTTP 404/);
    await expect(loadWidgets(["http://127.0.0.1:1/widgets.json"])).rejects.toThrow(/could not fetch/);
  });

  it("only ever GETs the static host", () => {
    expect(requests.every((r) => r.startsWith("GET "))).toBe(true);
  });
});

describe("local index files", () => {
  it("loads widgets.json from disk like a manifest", async () => {
    const defs = await loadWidgets([join(site, "widgets.json")]);
    expect(defs.map((d) => d.name)).toEqual(["chart", "remote"]);
    expect(typeof defs[0].esm).toBe("function");
  });
});
