// Smoke-test a deployed (or emulated) anymcpapp MCP endpoint:
//   node scripts/check-endpoint.mjs https://my-app.example.workers.dev/mcp [tool] [argsJson]
// Lists tools, calls one, reads its UI resource, and checks the widget payload + view runtime.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const [url, toolArg, argsJson = "{}"] = process.argv.slice(2);
if (!url) {
  console.error("usage: check-endpoint.mjs <mcp-url> [tool] [argsJson]");
  process.exit(2);
}

const client = new Client({ name: "anymcpapp-check", version: "0" });
await client.connect(new StreamableHTTPClientTransport(new URL(url)));
const { tools } = await client.listTools();
const tool = tools.find((t) => t.name === toolArg) ?? tools.find((t) => t._meta?.ui?.resourceUri);
if (!tool) throw new Error(`no widget tool found (tools: ${tools.map((t) => t.name).join(", ")})`);
const args = JSON.parse(argsJson);
const result = await client.callTool({ name: tool.name, arguments: args });
const payload = result.structuredContent?.anymcpapp;
if (!payload?.esm) throw new Error(`tool result has no widget payload: ${JSON.stringify(result).slice(0, 300)}`);
for (const [k, v] of Object.entries(args)) {
  if (JSON.stringify(payload.state[k]) !== JSON.stringify(v)) throw new Error(`state.${k} = ${JSON.stringify(payload.state[k])}, expected ${JSON.stringify(v)}`);
}
const uri = tool._meta.ui.resourceUri;
const resource = await client.readResource({ uri });
const html = resource.contents[0]?.text ?? "";
if (resource.contents[0]?.mimeType !== "text/html;profile=mcp-app") throw new Error(`bad resource mimeType ${resource.contents[0]?.mimeType}`);
if (!html.includes("anymcpapp-root") || html.length < 100_000) throw new Error(`resource HTML lacks the view runtime (${html.length} chars)`);
await client.close();
console.log(
  `ok ${url}: tools=[${tools.map((t) => t.name).join(", ")}] ${tool.name}.state=${JSON.stringify(payload.state)} ` +
    `esm=${"url" in payload.esm ? "url" : `${payload.esm.text.length}b inline`} html=${html.length}b csp=${JSON.stringify(resource.contents[0]._meta?.ui?.csp?.resourceDomains)}`,
);
