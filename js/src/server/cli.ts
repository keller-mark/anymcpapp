/**
 * npx anymcpapp [options] <widget...>
 *
 * Serves AFM (anywidget front-end module) widgets as MCP Apps.
 */
import { parseArgs } from "node:util";
import { createAnyMcpApp, VERSION } from "./server.ts";
import { loadWidgets, readRuntimeJs, serveHttp, serveStdio } from "./node.ts";
import { bundleWidgets } from "./bundle.ts";
import { exportStatic } from "./static.ts";

const USAGE = `Usage: anymcpapp [options] <widget...>
       anymcpapp static [--out <dir>] [--base-url <url>] <widget...>
       anymcpapp bundle [--out <file>] <widget...>

Serve anywidget front-end modules (AFM) as MCP Apps. The server keeps each displayed
widget's state in memory, so the model can read and change it on any host
(anymcpapp_get_state / anymcpapp_set_state); --stateless turns that off. For widgets that
need Python (validators, observers, @anywidget.experimental.command), use the Python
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

Options:
  --http                 serve Streamable HTTP at /mcp instead of stdio
  --host <host>          HTTP host (default 127.0.0.1)
  --port <port>          HTTP port (default 3001)
  --public-url <url>     URL browsers use to reach this server (serves widget assets by URL)
  --name <name>          server name (default "anymcpapp")
  --stateless            keep no widget state on the server (frontend-only: the model can
                         change a displayed widget only on hosts with app-provided tools)
  --sync-interval <ms>   how often views poll for the model's changes (default 2000; 0: never)
  --out <path>           static: output directory (default site);
                         bundle: output file (default widgets.generated.js)
  --base-url <url>       static: where the files will be served (for the printed config)
  --force                static: write into a non-empty directory
  -h, --help             show this help
  -v, --version          show the version

Examples:
  npx anymcpapp counter.widget.json                      # stdio (Claude Desktop, VS Code, ...)
  npx anymcpapp --http --port 3001 counter.widget.json   # http://127.0.0.1:3001/mcp
  npx anymcpapp static --out docs counter.widget.json    # GitHub Pages from /docs
  npx anymcpapp https://you.github.io/repo/widgets.json  # serve published widgets (stdio)
`;

async function main() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 20) {
    throw new Error(`Node.js >= 20 is required (found ${process.versions.node}).`);
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      http: { type: "boolean", default: false },
      host: { type: "string", default: process.env.HOST ?? "127.0.0.1" },
      port: { type: "string", default: process.env.PORT ?? "3001" },
      "public-url": { type: "string", default: process.env.PUBLIC_URL },
      name: { type: "string" },
      stateless: { type: "boolean", default: false },
      "sync-interval": { type: "string" },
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
  if (command === "scaffold") {
    throw new Error(
      "scaffold moved to a script in the anymcpapp repository: uv run serverless/scaffold.py <target> <widget...> (see README)",
    );
  }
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

  const publicUrl = values["public-url"];
  const allowedHosts = values.http
    ? ["localhost", "127.0.0.1", "[::1]", ...(publicUrl ? [new URL(publicUrl).hostname] : [])]
    : undefined;
  const app = createAnyMcpApp(await loadWidgets(positionals), {
    runtimeJs: readRuntimeJs(),
    name: values.name ?? "anymcpapp",
    publicUrl,
    allowedHosts: values.host === "0.0.0.0" ? undefined : allowedHosts,
    state: values.stateless ? false : undefined,
    syncIntervalMs: values["sync-interval"] === undefined ? undefined : Number(values["sync-interval"]),
  });

  if (values.http) {
    const port = Number(values.port);
    await serveHttp(app, { host: values.host, port });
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
