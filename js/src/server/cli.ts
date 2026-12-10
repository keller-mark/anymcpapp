/**
 * npx anymcpapp [options] <widget...>
 *
 * Serves AFM (anywidget front-end module) widgets as MCP Apps.
 */
import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { createAnyMcpApp, VERSION, type AnyMcpApp } from "./server.ts";
import { memoryStore } from "./state.ts";
import { FETCH_COMMAND, fetchProxy } from "./proxy.ts";
import { loadWidgets, nodePushHub, readRuntimeJs, serveHttp, servePush, serveStdio } from "./node.ts";
import { bundleWidgets } from "./bundle.ts";
import { exportStatic } from "./static.ts";

const USAGE = `Usage: anymcpapp [options] <widget...>
       anymcpapp static [--out <dir>] [--base-url <url>] <widget...>
       anymcpapp bundle [--out <file>] <widget...>
       anymcpapp scaffold <target> <widget...> [options]   (see anymcpapp scaffold --help)
       anymcpapp mcpb {node,python} <widget...> [options]  (see anymcpapp mcpb --help)

Serve anywidget front-end modules (AFM) as MCP Apps. Stateless by default: widget state
lives in the view, and to change a displayed widget the model calls the widget tool again,
which displays a new copy (or uses the view's own tools, on hosts that list them). --state
keeps state on the server so the model can change displayed widgets in place. For widgets
that need Python (validators, observers, @anywidget.experimental.command), use the Python
server: uvx anymcpapp <module:Class>.

Widgets:
  counter.widget.json            manifest (name, description, esm, css, inputSchema, csp)
  ./widget.js                    a local AFM file (any object is accepted as initial state)
  https://host/widget.js         an AFM module by URL
  npm:pkg@1.2.3/dist/widget.js   an AFM module from npm (via cdn.jsdelivr.net)
  widgets/                       every *.widget.json in a directory
  https://host/widgets.json      a published manifest or index (see \`static\`)

Commands:
  static                 write the widgets as static files (+ widgets.json index, index.html)
                         for GitHub Pages / S3; users run: npx -y anymcpapp <url>/widgets.json
  bundle                 write the widgets (sources inlined) as a JS module for createAnyMcpApp
  scaffold               generate a deployable serverless project (cloudflare, aws, vercel,
                         netlify, deno, gcp); runs the @anymcpapp/scaffold package
  mcpb                   build a double-clickable Claude Desktop bundle (.mcpb); runs the
                         @anymcpapp/mcpb package

Options:
  --http                 serve Streamable HTTP at /mcp instead of stdio
  --host <host>          HTTP host (default 127.0.0.1)
  --port <port>          HTTP port (default 3001)
  --public-url <url>     URL browsers use to reach this server (serves widget assets by URL)
  --name <name>          server name (default "anymcpapp")
  --state                keep displayed widgets' state in this process's memory, so the
                         model can change them in place (anymcpapp_get_state/_set_state);
                         views then poll the server
  --push                 with --state (implied): views hold a WebSocket to this process and sync
                         when the model changes their widget, instead of polling (they poll
                         only while the socket is down). Over stdio, push sockets get their own
                         listener on --host at a free port
  --sync-interval <ms>   with --state: how often views poll (default 2000; 0: never)
  --local-state          keep each widget's state in the user's browser (localStorage, under
                         its instance id) so it survives a page reload; nothing is stored on
                         the server. The model changes displayed widgets with
                         anymcpapp_set_state, applied in the browser. Cannot be combined
                         with --state
  --allow-shared-state   UNSAFE except on a single-user machine. With --state --http,
                         anonymous HTTP callers (all of them: the CLI has no auth) share one
                         state scope: anyone who can reach the server and holds a widget's
                         instance id can read and change it. Without it, --http --state keeps
                         no state (widgets are stateless). Not needed for stdio, where each
                         connection has its own scope
  --proxy                let views fetch public https URLs their CSP blocks through this
                         server (experimental.invoke("anymcpapp_fetch", ...); see USAGE)
  --out <path>           static: output directory (default site);
                         bundle: output file (default widgets.generated.js)
  --base-url <url>       static: where the files will be served (for the printed config)
  --force                static: write into a non-empty directory
  -h, --help             show this help
  -v, --version          show the version

Examples:
  npx anymcpapp counter.widget.json                      # stdio (Claude Desktop, VS Code, ...)
  npx anymcpapp --http --port 3001 counter.widget.json   # http://127.0.0.1:3001/mcp
  npx anymcpapp --push counter.widget.json               # stdio, server-side state, WebSocket push
  npx anymcpapp static --out docs counter.widget.json    # GitHub Pages from /docs
  npx anymcpapp https://you.github.io/repo/widgets.json  # serve published widgets (stdio)
`;

/** Commands that live in packages of their own, to keep this one (the server) lean. */
const TOOLS: Record<string, string> = { scaffold: "@anymcpapp/scaffold", mcpb: "@anymcpapp/mcpb" };

/**
 * Run `pkg`'s `main(argv)`: installed next to anymcpapp if it is, otherwise the release matching
 * this one, with npx (as `npx anymcpapp scaffold ...` has no way to install it).
 */
async function runTool(pkg: string, argv: string[]): Promise<number> {
  let mod: { main(argv: string[]): Promise<number> } | undefined;
  try {
    const specifier = pkg; // a variable: resolved at run time, not by the bundler or tsc
    mod = await import(specifier);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code !== "ERR_MODULE_NOT_FOUND" || !String((e as Error).message).includes(pkg)) throw e;
  }
  if (mod) return mod.main(argv);
  const spec = `${pkg}@${VERSION}`;
  console.error(`[anymcpapp] running ${spec} (npx --yes ${spec})`);
  const win = process.platform === "win32";
  const child = spawn(win ? "npx.cmd" : "npx", ["--yes", spec, ...argv], { stdio: "inherit", shell: win });
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

async function main() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 20) {
    throw new Error(`Node.js >= 20 is required (found ${process.versions.node}).`);
  }
  const [first, ...toolArgs] = process.argv.slice(2);
  if (first && Object.hasOwn(TOOLS, first)) {
    process.exitCode = await runTool(TOOLS[first], toolArgs);
    return;
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      http: { type: "boolean", default: false },
      host: { type: "string", default: process.env.HOST ?? "127.0.0.1" },
      port: { type: "string", default: process.env.PORT ?? "3001" },
      "public-url": { type: "string", default: process.env.PUBLIC_URL },
      name: { type: "string" },
      state: { type: "boolean", default: false },
      push: { type: "boolean", default: false },
      "sync-interval": { type: "string" },
      "allow-shared-state": { type: "boolean", default: false },
      "local-state": { type: "boolean", default: false },
      proxy: { type: "boolean", default: false },
      out: { type: "string" },
      force: { type: "boolean", default: false },
      "base-url": { type: "string" },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });
  if (values.version) return console.log(VERSION);
  if (values.help || positionals.length === 0) {
    (values.help ? console.log : console.error)(USAGE);
    process.exit(values.help ? 0 : 1);
  }

  const [command, ...rest] = positionals;
  if (command === "static") {
    if (!rest.length) throw new Error("static: give at least one widget");
    const result = await exportStatic({ specs: rest, out: values.out, name: values.name, baseUrl: values["base-url"], force: values.force });
    console.log(`Wrote ${result.dir} (widgets: ${result.widgets.join(", ")})\n\n${result.nextSteps}`);
    return;
  }
  if (command === "bundle") {
    if (!rest.length) throw new Error("bundle: give at least one widget");
    const out = values.out ?? "widgets.generated.js";
    const widgets = await bundleWidgets(rest, out);
    console.error(`[anymcpapp] wrote ${out} (${widgets.map((w) => w.name).join(", ")})`);
    return;
  }

  const state = values.state || values.push; // --push implies --state
  if (values["local-state"] && state) {
    throw new Error("--local-state is mutually exclusive with --state and --push: pick browser-local or server-side state");
  }
  const allowSharedState = values["allow-shared-state"];
  if (allowSharedState && !state) throw new Error("--allow-shared-state needs --state (or --push)");
  if (state && !values.http && allowSharedState) {
    console.error("[anymcpapp] --allow-shared-state has no effect over stdio (each connection has its own scope)");
  }
  if (state && values.http && !allowSharedState) {
    console.error(
      "[anymcpapp] note: --state over --http keeps no state for anonymous requests, which is every request here " +
        "(the CLI has no authentication), so widgets are stateless. On a machine only you use, add " +
        "--allow-shared-state; to serve several users, use createAnyMcpApp with authentication or a `scope`.",
    );
  }

  const publicUrl = values["public-url"];
  // HTTP requests reach this process with --http, and push sockets with --push (over stdio too).
  const allowedHosts = values.http || values.push
    ? ["localhost", "127.0.0.1", "[::1]", ...(publicUrl ? [new URL(publicUrl).hostname] : [])]
    : undefined;
  const push = values.push ? nodePushHub() : undefined;
  let app: AnyMcpApp | undefined;
  // Over stdio, views need an HTTP origin for their push sockets: a listener of its own.
  const pushUrl =
    push && !values.http
      ? (await servePush(push, (r) => app!.fetch(r), { host: values.host })).url
      : undefined;
  app = createAnyMcpApp(await loadWidgets(positionals), {
    runtimeJs: readRuntimeJs(),
    name: values.name ?? "anymcpapp",
    publicUrl,
    allowedHosts: values.host === "0.0.0.0" ? undefined : allowedHosts,
    state: state ? memoryStore() : false,
    push,
    pushUrl,
    localState: values["local-state"],
    // Only over HTTP: stdio connections are scoped on their own (and the warning would be noise).
    allowSharedState: state && values.http && allowSharedState,
    syncIntervalMs: values["sync-interval"] === undefined ? undefined : Number(values["sync-interval"]),
    commands: values.proxy ? { [FETCH_COMMAND]: fetchProxy() } : undefined,
  });
  if (pushUrl) console.error(`[anymcpapp] push sockets: ${pushUrl.replace(/^http/, "ws")}/anymcpapp/push/`);

  if (values.http) {
    const port = Number(values.port);
    await serveHttp(app, { host: values.host, port, push });
    // stdout is free in HTTP mode, but keep logs on stderr for consistency with stdio mode.
    console.error(`[anymcpapp] MCP endpoint: http://${values.host}:${port}/mcp`);
    if (publicUrl) console.error(`[anymcpapp] public URL: ${publicUrl.replace(/\/+$/, "")}/mcp`);
  } else {
    await serveStdio(app);
  }
}

main().catch((e) => {
  console.error(`[anymcpapp] ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
