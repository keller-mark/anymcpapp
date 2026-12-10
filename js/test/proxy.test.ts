// @vitest-environment node
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { RESULT_KEY } from "../src/protocol.ts";
import { FETCH_COMMAND, fetchProxy, publicHttpsUrl, type FetchProxyOptions } from "../src/server/proxy.ts";
import { createAnyMcpApp } from "../src/server/server.ts";

const BODY = new Uint8Array([...Array(100).keys()]);

/** A fake origin: /data (honors Range), /norange (ignores it), /big, /redirect-*, /missing. */
function fakeFetch(log: string[] = []): typeof fetch {
  return (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const range = new Headers(init.headers).get("range");
    log.push(`${url.href}${range ? ` ${range}` : ""}`);
    if (url.pathname === "/redirect-public") return new Response(null, { status: 302, headers: { location: "/data" } });
    if (url.pathname === "/redirect-private") return new Response(null, { status: 302, headers: { location: "https://169.254.169.254/x" } });
    if (url.pathname === "/loop") return new Response(null, { status: 302, headers: { location: "/loop" } });
    if (url.pathname === "/big") return new Response(new Uint8Array(5000));
    if (url.pathname === "/missing") return new Response("no", { status: 404 });
    if (url.pathname === "/data" && range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range)!;
      const [start, end] = m[1] === "" ? [BODY.length - Number(m[2]), BODY.length - 1] : [Number(m[1]), m[2] ? Number(m[2]) : BODY.length - 1];
      return new Response(BODY.slice(start, end + 1), { status: 206 });
    }
    return new Response(BODY);
  }) as typeof fetch;
}

async function call(requests: unknown[], opts: FetchProxyOptions = {}, log?: string[]) {
  const [res, buffers = []] = await fetchProxy({ fetch: fakeFetch(log), ...opts })({ requests }, [], { widget: "w" });
  return { results: (res as any).results, bodies: buffers.map((b) => [...b]) };
}

describe("publicHttpsUrl", () => {
  it.each([
    ["https://data.example.org/x", true],
    ["https://8.8.8.8/x", true],
    ["http://data.example.org/x", false],
    ["https://localhost/x", false],
    ["https://foo.localhost/x", false],
    ["https://metadata.google.internal/x", false],
    ["https://printer.local/x", false],
    ["https://intranet/x", false],
    ["https://127.0.0.1/x", false],
    ["https://2130706433/x", false], // 127.0.0.1 in disguise
    ["https://10.1.2.3/x", false],
    ["https://172.20.0.1/x", false],
    ["https://192.168.1.1/x", false],
    ["https://169.254.169.254/latest", false],
    ["https://100.64.0.1/x", false],
    ["https://[::1]/x", false],
    ["https://user:pw@data.example.org/x", false],
  ])("%s -> %s", (url, ok) => expect(publicHttpsUrl(new URL(url))).toBe(ok));
});

describe("fetchProxy", () => {
  it("fetches whole bodies and byte ranges, slicing when the server ignores Range", async () => {
    const log: string[] = [];
    const { results, bodies } = await call(
      [
        { url: "https://a.org/data" },
        { url: "https://a.org/data", offset: 10, length: 3 },
        { url: "https://a.org/data", suffixLength: 2 },
        { url: "https://a.org/norange", offset: 5, length: 2 },
        { url: "https://a.org/norange", suffixLength: 1 },
        { url: "https://a.org/missing" },
      ],
      {},
      log,
    );
    expect(results).toEqual([{ status: 200 }, { status: 206 }, { status: 206 }, { status: 200 }, { status: 200 }, { status: 404 }]);
    expect(bodies[0]).toHaveLength(100);
    expect(bodies.slice(1)).toEqual([[10, 11, 12], [98, 99], [5, 6], [99], []]);
    expect(log).toContain("https://a.org/data bytes=10-12");
    expect(log).toContain("https://a.org/data bytes=-2");
  });

  it("refuses disallowed URLs, including redirect targets, and caps redirects", async () => {
    const { results } = await call([
      { url: "https://127.0.0.1/data" },
      { url: "http://a.org/data" },
      { url: "https://a.org/redirect-private" },
      { url: "https://a.org/redirect-public" },
      { url: "https://a.org/loop" },
      { url: "not a url" },
      { url: "https://a.org/data", offset: -1 },
    ]);
    expect(results).toEqual([
      { status: 0, error: "not allowed: https://127.0.0.1" },
      { status: 0, error: "not allowed: http://a.org" },
      { status: 0, error: "not allowed: https://169.254.169.254" },
      { status: 200 },
      { status: 302, error: "too many redirects" },
      { status: 0, error: "invalid url" },
      { status: 0, error: "invalid range" },
    ]);
  });

  it("honors a custom allow", async () => {
    const { results } = await call([{ url: "https://a.org/data" }, { url: "https://b.org/data" }], {
      allow: (u) => u.hostname === "b.org",
    });
    expect(results.map((r: any) => r.status)).toEqual([0, 200]);
  });

  it("spends at most maxRequests subrequests (redirects included) and asks for a retry of the rest", async () => {
    const log: string[] = [];
    const { results } = await call(
      [{ url: "https://a.org/redirect-public" }, { url: "https://a.org/data" }, { url: "https://a.org/data" }],
      { maxRequests: 3 },
      log,
    );
    expect(log).toHaveLength(3);
    expect(results.filter((r: any) => r.retry)).toEqual([{ status: 0, retry: true }]);
  });

  it("returns at most maxBytes per call (the rest: retry), and fails bodies that can never fit", async () => {
    const { results, bodies } = await call(
      [{ url: "https://a.org/data" }, { url: "https://a.org/data" }, { url: "https://a.org/big" }],
      { maxBytes: 150 },
    );
    expect(results).toEqual([{ status: 200 }, { status: 0, retry: true }, { status: 413, error: "larger than 150 bytes" }]);
    expect(bodies.map((b) => b.length)).toEqual([100, 0, 0]);
  });

  it("rejects malformed messages and oversized batches", async () => {
    const proxy = fetchProxy({ fetch: fakeFetch(), maxBatch: 1 });
    await expect(async () => proxy({}, [], { widget: "w" })).rejects.toThrow(/expected \{ requests/);
    await expect(async () => proxy({ requests: [{}, {}] }, [], { widget: "w" })).rejects.toThrow(/at most 1/);
  });
});

describe("server commands", () => {
  const widget = { name: "viewer", esm: { text: "export default { render() {} };" } };

  async function connect(commands?: Record<string, any>, state = false) {
    const { memoryStore } = await import("../src/server/state.ts");
    const app = createAnyMcpApp([widget], { runtimeJs: "", commands, state: state ? memoryStore() : false });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await app.createServer().connect(st);
    const client = new Client({ name: "t", version: "0" });
    await client.connect(ct);
    return client;
  }

  it("are off by default: no invoke tool and no commands in the payload", async () => {
    const client = await connect();
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["viewer"]);
    const res: any = await client.callTool({ name: "viewer", arguments: {} });
    expect(res.structuredContent[RESULT_KEY].commands).toBeUndefined();
  });

  it("register an app-only invoke tool, list the commands in the payload, and round-trip buffers", async () => {
    const client = await connect({
      echo: (msg: unknown, buffers: Uint8Array[], ctx: any) => [{ msg, widget: ctx.widget, n: buffers.length }, [new Uint8Array([7, 8])]],
      [FETCH_COMMAND]: fetchProxy({ fetch: fakeFetch() }),
    });
    const tools = (await client.listTools()).tools;
    const invoke = tools.find((t) => t.name === "anymcpapp_invoke")!;
    expect(invoke._meta).toEqual({ ui: { visibility: ["app"] } });
    const shown: any = await client.callTool({ name: "viewer", arguments: {} });
    const payload = shown.structuredContent[RESULT_KEY];
    expect(payload.commands).toEqual(["echo", FETCH_COMMAND]);
    expect(payload.backend).toBe(false); // still stateless

    const res: any = await client.callTool({
      name: "anymcpapp_invoke",
      arguments: { widget: "viewer", instance: payload.instance, name: "echo", msg: { a: 1 }, buffers: ["AQ=="] },
    });
    expect(res.structuredContent).toEqual({ response: { msg: { a: 1 }, widget: "viewer", n: 1 }, buffers: ["Bwg="] });

    const fetched: any = await client.callTool({
      name: "anymcpapp_invoke",
      arguments: { widget: "viewer", name: FETCH_COMMAND, msg: { requests: [{ url: "https://a.org/data", offset: 0, length: 2 }] } },
    });
    expect(fetched.structuredContent).toEqual({ response: { results: [{ status: 206 }] }, buffers: ["AAE="] });
  });

  it("report unknown commands and widgets, and command failures, as tool errors", async () => {
    const client = await connect({ boom: () => { throw new Error("kaput"); } }, true);
    const err = async (args: any) => {
      const res: any = await client.callTool({ name: "anymcpapp_invoke", arguments: args });
      expect(res.isError).toBe(true);
      return res.content[0].text;
    };
    expect(await err({ widget: "viewer", name: "nope" })).toMatch(/unknown command/);
    expect(await err({ widget: "other", name: "boom" })).toMatch(/unknown widget/);
    expect(await err({ widget: "viewer", name: "boom" })).toMatch(/boom failed: kaput/);
  });

  it("validate command names", () => {
    expect(() => createAnyMcpApp([widget], { runtimeJs: "", commands: { "bad name": () => [null] } })).toThrow(/invalid command name/);
  });
});
