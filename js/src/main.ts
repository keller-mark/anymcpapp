/**
 * Entry point of the view bundle (dist/anymcpapp.js) that the server inlines into the UI
 * resource. Connects to the host and renders whatever widget the tool result names.
 */
import { App } from "@modelcontextprotocol/ext-apps";
import { AnyMcpAppRuntime } from "./app.ts";

const root = document.getElementById("anymcpapp-root") ?? document.body.appendChild(document.createElement("div"));
// `tools`: the view provides <widget>_get_state / <widget>_set_state to hosts that support app tools.
const app = new App({ name: "anymcpapp", version: "0.4.0" }, { tools: { listChanged: true } });
const runtime = new AnyMcpAppRuntime({ root, app });

// Exposed for debugging and end-to-end tests.
(globalThis as any).__anymcpapp = runtime;

runtime.start().catch((e) => {
  console.error("[anymcpapp] failed to connect to host", e);
});
