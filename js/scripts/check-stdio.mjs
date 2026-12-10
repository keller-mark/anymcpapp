// Smoke-test an anymcpapp server started over stdio (e.g. the command in an .mcpb manifest):
//   node scripts/check-stdio.mjs [--cwd DIR] -- <command> [args...]
// Lists tools, calls each widget tool, and checks the payload and the view's UI resource. When a
// payload has a push URL, opens the socket the way a view would and checks that the server answers
// pings and rings it after anymcpapp_set_state.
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
// `anymcpapp_set_state` has a view of its own with --local-state (it delivers the change in the browser).
const widgets = tools.filter((t) => t._meta?.ui?.resourceUri && t.name !== "anymcpapp_set_state");
if (!widgets.length) throw new Error(`no widget tools (tools: ${tools.map((t) => t.name).join(", ")})`);
const report = [];
for (const tool of widgets) {
  const result = await client.callTool({ name: tool.name, arguments: {} });
  const payload = result.structuredContent?.anymcpapp;
  if (!payload?.esm) throw new Error(`${tool.name}: no widget payload: ${JSON.stringify(result).slice(0, 300)}`);
  const html = (await client.readResource({ uri: tool._meta.ui.resourceUri })).contents[0]?.text ?? "";
  if (!html.includes("anymcpapp-root") || html.length < 100_000) throw new Error(`${tool.name}: resource lacks the view runtime`);
  const flags = [`backend=${payload.backend !== false}`];
  if (payload.local_state) {
    flags.push("local_state");
    await checkLocalSetState(tool.name, payload);
  }
  if (payload.sync_interval_ms !== undefined) flags.push(`sync=${payload.sync_interval_ms}`);
  if (payload.commands?.length) flags.push(`commands=${payload.commands.join("+")}`);
  if (payload.push_url) {
    const csp = (await client.readResource({ uri: tool._meta.ui.resourceUri })).contents[0]?._meta?.ui?.csp;
    if (!csp?.connectDomains?.includes(new URL(payload.push_url).origin)) throw new Error(`${tool.name}: CSP doesn't allow ${payload.push_url}`);
    await checkPush(tool.name, payload);
    flags.push("push");
  }
  report.push(`${tool.name}(${flags.join(", ")}, state=${JSON.stringify(payload.state)})`);
}

/** With local state, `anymcpapp_set_state` returns the patch for its own view to hand to the widget's. */
async function checkLocalSetState(name, payload) {
  const [key, value] = Object.entries(payload.state)[0] ?? [];
  if (key === undefined) return;
  const res = await client.callTool({ name: "anymcpapp_set_state", arguments: { widget: name, instance: payload.instance, state: { [key]: value } } });
  const patch = res.structuredContent?.anymcpapp_local_patch;
  if (res.isError || patch?.instance !== payload.instance) throw new Error(`${name}: local set_state failed: ${JSON.stringify(res).slice(0, 300)}`);
}

/** Open the view's push socket: "ping" gets "pong", and a change by the model rings it with "sync". */
async function checkPush(name, payload) {
  const ws = new WebSocket(payload.push_url);
  const received = [];
  let wake = () => {};
  ws.onmessage = (e) => {
    received.push(String(e.data));
    wake();
  };
  const next = (what) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${name}: no ${what} on ${payload.push_url}`)), 10_000);
      const check = () => {
        if (!received.length) return;
        clearTimeout(timer);
        wake = () => {}; // messages after this one wait for the next call
        resolve(received.shift());
      };
      wake = check;
      check();
    });
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error(`${name}: could not open ${payload.push_url}`));
  });
  ws.send("ping");
  if ((await next("pong")) !== "pong") throw new Error(`${name}: push socket didn't answer the ping`);
  const [key, value] = Object.entries(payload.state)[0] ?? [];
  if (key !== undefined) {
    const changed = typeof value === "number" ? value + 1 : value;
    const res = await client.callTool({ name: "anymcpapp_set_state", arguments: { instance: payload.instance, state: { [key]: changed } } });
    if (res.isError) throw new Error(`${name}: set_state failed: ${JSON.stringify(res.content)}`);
    if ((await next("ring")) !== "sync") throw new Error(`${name}: push socket wasn't rung after set_state`);
  }
  ws.close();
}
await client.close();
console.log(`ok: ${tools.length} tools; widgets ${report.join(", ")}`);
