// @vitest-environment node
import { connect as netConnect } from "node:net";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RESULT_KEY } from "../src/protocol.ts";
import { nodePushHub, serveHttp, servePush } from "../src/server/node.ts";
import { createAnyMcpApp, type AnyMcpApp } from "../src/server/server.ts";
import { memoryStore } from "../src/server/state.ts";
import type { WidgetDefinition } from "../src/server/widget.ts";

const counter: WidgetDefinition = {
  name: "counter",
  esm: { text: "export default { render() {} };" },
  inputSchema: { type: "object", properties: { count: { type: "integer", default: 0 } } },
};

const closers: (() => void)[] = [];
afterEach(() => {
  while (closers.length) closers.pop()!();
  vi.restoreAllMocks();
});

/** Open a WebSocket and collect its messages; resolves once open (rejects if it can't open). */
function openSocket(url: string): Promise<{ ws: WebSocket; messages: string[]; next(): Promise<string> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const messages: string[] = [];
    const waiting: ((m: string) => void)[] = [];
    ws.onmessage = (e) => {
      const w = waiting.shift();
      if (w) w(String(e.data));
      else messages.push(String(e.data));
    };
    ws.onopen = () => {
      closers.push(() => ws.close());
      resolve({
        ws,
        messages,
        next: () => (messages.length ? Promise.resolve(messages.shift()!) : new Promise((r) => waiting.push(r))),
      });
    };
    ws.onerror = () => reject(new Error(`could not open ${url}`));
  });
}

describe("Node push (stdio: servePush + pushUrl)", () => {
  async function setup() {
    const push = nodePushHub();
    let app: AnyMcpApp | undefined;
    const { server, url } = await servePush(push, (r) => app!.fetch(r));
    closers.push(() => server.close());
    app = createAnyMcpApp([counter], { runtimeJs: "", state: memoryStore(), push, pushUrl: url, allowedHosts: ["127.0.0.1"] });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await app.createServer().connect(st);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(ct);
    return { app, client, url };
  }

  it("gives stdio views a ws:// push URL on the local listener, allowed by the CSP", async () => {
    const { client, url } = await setup();
    const p = ((await client.callTool({ name: "counter", arguments: {} })) as any).structuredContent[RESULT_KEY];
    const wsBase = url.replace(/^http/, "ws");
    expect(p.push_url).toMatch(new RegExp(`^${wsBase}/anymcpapp/push/[0-9a-f]{32}$`));
    const res: any = await client.readResource({ uri: "ui://anymcpapp/counter.html" });
    expect(res.contents[0]._meta.ui.csp.connectDomains).toContain(wsBase);
  });

  it("rings the view's socket when the model changes its widget, and answers pings", async () => {
    const { client } = await setup();
    const p = ((await client.callTool({ name: "counter", arguments: {} })) as any).structuredContent[RESULT_KEY];
    const sock = await openSocket(p.push_url);
    sock.ws.send("ping");
    expect(await sock.next()).toBe("pong");
    await client.callTool({ name: "anymcpapp_set_state", arguments: { instance: p.instance, state: { count: 4 } } });
    expect(await sock.next()).toBe("sync");
  });

  it("refuses unknown paths, malformed channels and foreign hosts", async () => {
    const { url } = await setup();
    const ws = url.replace(/^http/, "ws");
    await expect(openSocket(`${ws}/anymcpapp/push/nothex`)).rejects.toThrow();
    await expect(openSocket(`${ws}/elsewhere`)).rejects.toThrow();
    const plain = await fetch(`${url}/mcp`, { method: "POST" });
    expect(plain.status).toBe(404); // the push listener serves push sockets only
    // DNS rebinding: a page on another host name can't open the socket.
    const status = await new Promise<string>((resolve) => {
      const { port } = new URL(url);
      const s = netConnect(Number(port), "127.0.0.1", () => {
        s.write(
          `GET /anymcpapp/push/${"a".repeat(32)} HTTP/1.1\r\nHost: evil.example:${port}\r\nUpgrade: websocket\r\n` +
            "Connection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
        );
      });
      s.once("data", (d) => {
        resolve(d.toString().split("\r\n")[0]);
        s.destroy();
      });
    });
    expect(status).toBe("HTTP/1.1 403 Forbidden");
  });

  it("closes sockets that send unmasked frames", async () => {
    const { client } = await setup();
    const p = ((await client.callTool({ name: "counter", arguments: {} })) as any).structuredContent[RESULT_KEY];
    const u = new URL(p.push_url);
    const closed = await new Promise<boolean>((resolve) => {
      const s = netConnect(Number(u.port), "127.0.0.1", () => {
        s.write(
          `GET ${u.pathname} HTTP/1.1\r\nHost: 127.0.0.1:${u.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
        );
      });
      let data = Buffer.alloc(0);
      s.on("data", (d: Buffer) => {
        data = Buffer.concat([data, d]);
        if (data.includes("\r\n\r\n") && !s.writableEnded) {
          expect(data.toString()).toContain("Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
          s.write(Buffer.from([0x81, 0x04, ...Buffer.from("ping")])); // unmasked: a protocol error
        }
      });
      s.on("close", () => resolve(true));
    });
    expect(closed).toBe(true);
  });
});

describe("Node push (--http: serveHttp with a push hub)", () => {
  it("serves push sockets on the MCP server's own origin", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const push = nodePushHub();
    const app = createAnyMcpApp([counter], {
      runtimeJs: "",
      state: memoryStore(),
      push,
      allowSharedState: true,
      allowedHosts: ["127.0.0.1"],
    });
    const server = await serveHttp(app, { host: "127.0.0.1", port: 0, push });
    closers.push(() => server.close());
    const { port } = server.address() as { port: number };
    const call = async (name: string, args: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      const text = await res.text();
      return (text.startsWith("{") ? JSON.parse(text) : JSON.parse(text.split("\n").find((l) => l.startsWith("data:"))!.slice(5))).result;
    };
    const p = (await call("counter", {})).structuredContent[RESULT_KEY];
    expect(p.push_url).toMatch(new RegExp(`^ws://127\\.0\\.0\\.1:${port}/anymcpapp/push/[0-9a-f]{32}$`));
    const sock = await openSocket(p.push_url);
    await call("anymcpapp_set_state", { instance: p.instance, state: { count: 2 } });
    expect(await sock.next()).toBe("sync");
  });
});

describe("createAnyMcpApp pushUrl", () => {
  it("needs push", () => {
    expect(() => createAnyMcpApp([counter], { runtimeJs: "", state: memoryStore(), pushUrl: "http://127.0.0.1:1" })).toThrow(/needs `push`/);
  });
});
