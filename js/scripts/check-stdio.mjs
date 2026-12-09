// Smoke-test an anymcpapp server started over stdio (e.g. the command in an .mcpb manifest):
//   node scripts/check-stdio.mjs [--cwd DIR] -- <command> [args...]
// Lists tools, calls each widget tool, and checks the payload and the view's UI resource.
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
if (sep < 0 || sep === argv.length - 1) {
  console.error("usage: check-stdio.mjs [--cwd DIR] -- <command> [args...]");
  process.exit(2);
}
const opts = argv.slice(0, sep);
const [command, ...args] = argv.slice(sep + 1);
const cwd = opts[0] === "--cwd" ? opts[1] : process.cwd();

const client = new Client({ name: "anymcpapp-check", version: "0" });
await client.connect(new StdioClientTransport({ command, args, cwd, stderr: "inherit" }));
const { tools } = await client.listTools();
const widgets = tools.filter((t) => t._meta?.ui?.resourceUri);
if (!widgets.length) throw new Error(`no widget tools (tools: ${tools.map((t) => t.name).join(", ")})`);
const report = [];
for (const tool of widgets) {
  const result = await client.callTool({ name: tool.name, arguments: {} });
  const payload = result.structuredContent?.anymcpapp;
  if (!payload?.esm) throw new Error(`${tool.name}: no widget payload: ${JSON.stringify(result).slice(0, 300)}`);
  const html = (await client.readResource({ uri: tool._meta.ui.resourceUri })).contents[0]?.text ?? "";
  if (!html.includes("anymcpapp-root") || html.length < 100_000) throw new Error(`${tool.name}: resource lacks the view runtime`);
  report.push(`${tool.name}(backend=${payload.backend !== false}, state=${JSON.stringify(payload.state)})`);
}
await client.close();
console.log(`ok: ${tools.length} tools; widgets ${report.join(", ")}`);
