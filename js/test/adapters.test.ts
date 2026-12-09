// @vitest-environment node
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { RESULT_KEY } from "../src/protocol.ts";
import { toLambdaHandler, toNodeListener, type LambdaHttpEvent } from "../src/server/adapters.ts";
import { createAnyMcpApp } from "../src/server/server.ts";

const app = createAnyMcpApp(
  [
    {
      name: "counter",
      esm: { text: "export default { render() {} };" },
      inputSchema: { type: "object", properties: { count: { type: "integer", default: 0 } } },
    },
  ],
  { runtimeJs: "/* runtime */" },
);

async function roundtrip(url: string, fetchImpl?: typeof fetch) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), fetchImpl ? { fetch: fetchImpl } : undefined));
  const { tools } = await client.listTools();
  const result = await client.callTool({ name: "counter", arguments: { count: 7 } });
  const resource = await client.readResource({ uri: "ui://anymcpapp/counter.html" });
  await client.close();
  return { tools, result, resource };
}

function expectWorking({ tools, result, resource }: Awaited<ReturnType<typeof roundtrip>>) {
  expect(tools.map((t) => t.name).filter((n) => !n.startsWith("anymcpapp_"))).toEqual(["counter"]);
  expect((result.structuredContent as any)[RESULT_KEY].state).toEqual({ count: 7 });
  expect(resource.contents[0].mimeType).toBe("text/html;profile=mcp-app");
}

/** A fetch that goes through a Lambda Function URL event (payload 2.0), as AWS would deliver it. */
function lambdaFetch(base64Bodies: boolean): typeof fetch {
  const handler = toLambdaHandler(app.fetch);
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => (headers[k] = v));
    headers.host = "abc123.lambda-url.us-east-1.on.aws";
    const text = req.body ? await req.text() : null;
    const event: LambdaHttpEvent = {
      version: "2.0",
      rawPath: url.pathname,
      rawQueryString: url.search.slice(1),
      headers,
      requestContext: { domainName: headers.host, http: { method: req.method, path: url.pathname } },
      body: text === null ? undefined : base64Bodies ? Buffer.from(text).toString("base64") : text,
      isBase64Encoded: base64Bodies,
    };
    const out = await handler(event);
    const body = out.isBase64Encoded ? Buffer.from(out.body, "base64") : out.body;
    return new Response([204, 304].includes(out.statusCode) ? null : body, { status: out.statusCode, headers: out.headers });
  }) as typeof fetch;
}

describe("toLambdaHandler", () => {
  it("serves MCP through Function URL events", async () => {
    expectWorking(await roundtrip("https://abc123.lambda-url.us-east-1.on.aws/mcp", lambdaFetch(false)));
  });

  it("decodes base64 request bodies", async () => {
    expectWorking(await roundtrip("https://abc123.lambda-url.us-east-1.on.aws/mcp", lambdaFetch(true)));
  });

  it("handles API Gateway REST (v1) events and CORS preflight", async () => {
    const handler = toLambdaHandler(app.fetch);
    const res = await handler({
      httpMethod: "OPTIONS",
      path: "/prod/mcp",
      headers: { Host: "x.execute-api.us-east-1.amazonaws.com" },
      queryStringParameters: { a: "1" },
    });
    expect(res.statusCode).toBe(204);
    expect(res.headers["access-control-allow-origin"]).toBe("*");
    const missing = await handler({ httpMethod: "GET", path: "/nope", headers: {} });
    expect(missing.statusCode).toBe(404);
    expect(missing.isBase64Encoded).toBe(false);
  });
});

async function listen(listener: (req: IncomingMessage, res: any) => void) {
  const server = createServer(listener);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

describe("toNodeListener", () => {
  it("serves MCP over node:http (streamed bodies)", async () => {
    const { server, url } = await listen(toNodeListener(app.fetch));
    try {
      expectWorking(await roundtrip(`${url}/mcp`));
    } finally {
      server.close();
    }
  });

  it("uses rawBody when middleware already consumed the stream (Cloud Functions Framework)", async () => {
    const listener = toNodeListener(app.fetch);
    const { server, url } = await listen(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      Object.assign(req, { rawBody: Buffer.concat(chunks), body: JSON.parse(Buffer.concat(chunks).toString() || "null") });
      await listener(req as any, res);
    });
    try {
      expectWorking(await roundtrip(`${url}/mcp`));
    } finally {
      server.close();
    }
  });

  it("routes paths that end in /mcp (functions mounted under a prefix)", async () => {
    const { server, url } = await listen(toNodeListener(app.fetch));
    try {
      expectWorking(await roundtrip(`${url}/my-function/mcp`));
    } finally {
      server.close();
    }
  });
});
