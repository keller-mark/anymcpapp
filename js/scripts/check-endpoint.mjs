// Smoke-test a deployed (or emulated) anymcpapp MCP endpoint:
//   node scripts/check-endpoint.mjs https://my-app.example.workers.dev/mcp [tool] [argsJson]
// Lists tools, calls one, reads its UI resource, and checks the widget payload + view runtime.
// If the server keeps widget state, also checks that a view update and anymcpapp_set_state round-trip.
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
let stateCheck = "stateless";
if (payload.backend && tools.some((t) => t.name === "anymcpapp_set_state")) {
  // Serverless platforms may route these calls to different instances: with the default in-memory
  // store, the comm call restores the instance from the view's snapshot (as the real view does).
  const comm = async (message) => {
    const args = { instance: payload.instance, message };
    let res = (await client.callTool({ name: "anymcpapp_comm", arguments: args })).structuredContent;
    if (res?.unknown_instance) {
      const restore = { widget: payload.widget, state: payload.state, buffer_paths: [], buffers: [] };
      res = (await client.callTool({ name: "anymcpapp_comm", arguments: { ...args, restore } })).structuredContent;
    }
    return res;
  };
  // A key the widget accepts: its first integer property, or any key if the schema is open.
  const props = tool.inputSchema?.properties ?? {};
  const key = Object.keys(props).find((k) => props[k]?.type === "integer") ?? (Object.keys(props).length ? null : "__check");
  if (!key) {
    stateCheck = "state check skipped (no integer key)";
  } else {
    await comm({ data: { method: "update", state: { [key]: 1 }, buffer_paths: [] }, buffers: [] });
    const set = await client.callTool({ name: "anymcpapp_set_state", arguments: { instance: payload.instance, state: { [key]: 2 } } });
    if (set.isError && /unknown widget instance/.test(set.content?.[0]?.text ?? "")) {
      stateCheck = "set_state reached another instance (in-memory store; use a shared store)";
    } else if (set.isError) {
      throw new Error(`anymcpapp_set_state failed: ${set.content?.[0]?.text}`);
    } else {
      const synced = await comm({ data: { method: "sync" }, buffers: [] });
      const got = synced?.messages?.[0]?.data?.state?.[key];
      if (got === 2) stateCheck = "state round trip ok";
      else if (synced?.unknown_instance === undefined && !synced?.messages?.length) stateCheck = "sync reached another instance (in-memory store; use a shared store)";
      else throw new Error(`sync did not return the change: ${JSON.stringify(synced)}`);
    }
  }
}
await client.close();
console.log(
  `ok ${url}: tools=[${tools.map((t) => t.name).join(", ")}] ${tool.name}.state=${JSON.stringify(payload.state)} ` +
    `esm=${"url" in payload.esm ? "url" : `${payload.esm.text.length}b inline`} html=${html.length}b csp=${JSON.stringify(resource.contents[0]._meta?.ui?.csp?.resourceDomains)} ${stateCheck}`,
);
