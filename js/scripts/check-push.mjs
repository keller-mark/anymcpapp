#!/usr/bin/env node
// Smoke-test WebSocket push on a deployment (or local runtime) with server-side state and a push hub:
// display a widget, open its push socket, change it with anymcpapp_set_state, and expect a "sync" ring.
//
//   node js/scripts/check-push.mjs https://<deployment>/mcp <widget> ['{"key": value}']
//
// Uses Node's built-in fetch and WebSocket (Node >= 22). Exits non-zero on failure.
const [url, widget, patchJson = '{"count": 42}'] = process.argv.slice(2);
if (!url || !widget) {
  console.error("usage: check-push.mjs <mcp url> <widget> [state patch json]");
  process.exit(2);
}

let id = 0;
async function rpc(method, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const text = await res.text();
  const line = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))?.slice(5);
  const msg = JSON.parse(line ?? "null");
  if (!msg || msg.error) throw new Error(`${method}: ${JSON.stringify(msg?.error ?? text)}`);
  return msg.result;
}

const fail = (m) => {
  console.error(`FAIL ${m}`);
  process.exit(1);
};

const shown = await rpc("tools/call", { name: widget, arguments: {} });
const payload = shown.structuredContent?.anymcpapp;
if (!payload?.push_url) fail(`no push_url in the ${widget} payload (state and push enabled?)`);
console.log(`push_url ${payload.push_url}`);

const read = await rpc("resources/read", { uri: `ui://anymcpapp/${widget}.html` });
const origin = new URL(payload.push_url).origin;
if (!read.contents[0]._meta.ui.csp.connectDomains.includes(origin)) fail(`CSP connectDomains lacks ${origin}`);

const ws = new WebSocket(payload.push_url);
const messages = [];
ws.onmessage = (e) => messages.push(String(e.data));
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = () => reject(new Error("socket failed to open"));
  setTimeout(() => reject(new Error("socket open timed out")), 10_000);
}).catch((e) => fail(e.message));

ws.send("ping");
const set = await rpc("tools/call", { name: "anymcpapp_set_state", arguments: { instance: payload.instance, state: JSON.parse(patchJson) } });
if (set.isError) fail(`set_state: ${JSON.stringify(set.content)}`);

const deadline = Date.now() + 10_000;
while (!(messages.includes("sync") && messages.includes("pong")) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
ws.close();
if (!messages.includes("pong")) fail(`no pong (got ${JSON.stringify(messages)})`);
if (!messages.includes("sync")) fail(`no sync ring after set_state (got ${JSON.stringify(messages)})`);

const sync = await rpc("tools/call", { name: "anymcpapp_comm", arguments: { instance: payload.instance, message: { data: { method: "sync" }, buffers: [] } } });
if (!sync.structuredContent?.messages?.length) fail("the ring came, but the sync returned no change");
console.log(`OK push: ring + sync for ${widget} ${payload.instance}`);
