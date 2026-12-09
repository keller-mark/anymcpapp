/**
 * npx anymcpapp [options] <widget...>
 *
 * Serves AFM (anywidget front-end module) widgets as MCP Apps, frontend-only and stateless.
 */
import { parseArgs } from "node:util";
import { createAnyMcpApp, VERSION } from "./server.ts";
import { loadWidgets, readRuntimeJs, serveHttp, serveStdio } from "./node.ts";
import { bundleWidgets, scaffold, TARGETS, type Target } from "./scaffold.ts";
import { exportStatic } from "./static.ts";

const USAGE = `Usage: anymcpapp [options] <widget...>
       anymcpapp scaffold <target> [--out <dir>] [--name <name>] <widget...>
       anymcpapp static [--out <dir>] [--base-url <url>] <widget...>
       anymcpapp bundle [--out <file>] <widget...>

Serve anywidget front-end modules (AFM) as MCP Apps. Frontend-only and stateless:
widget state lives in the view. For widgets that need Python (validators, observers,
@anywidget.experimental.command), use the Python server: uvx anymcpapp <module:Class>.

Widgets:
  counter.widget.json            manifest (name, description, esm, css, inputSchema, csp)
  ./widget.js                    a local AFM file (any object is accepted as initial state)
  https://host/widget.js         an AFM module by URL
  npm:pkg@1.2.3/dist/widget.js   an AFM module from npm (via cdn.jsdelivr.net)
  widgets/                       every *.widget.json in a directory
  https://host/widgets.json      a published manifest or index (see \`static\`)

Commands:
  scaffold <target>      generate a deployable serverless project for the widgets. Targets:
                         ${TARGETS.join(", ")}
  static                 write the widgets as static files (+ widgets.json index, index.html)
                         for GitHub Pages / S3; users run: npx -y anymcpapp <url>/widgets.json
  bundle                 write the widgets (sources inlined) as a JS module for createAnyMcpApp

Options:
  --http                 serve Streamable HTTP at /mcp instead of stdio
  --host <host>          HTTP host (default 127.0.0.1)
  --port <port>          HTTP port (default 3001)
  --public-url <url>     URL browsers use to reach this server (serves widget assets by URL)
  --name <name>          server name (default "anymcpapp")
  --out <path>           scaffold: output directory (default anymcpapp-<target>);
                         static: output directory (default site);
                         bundle: output file (default widgets.generated.js)
  --anymcpapp <spec>     scaffold: version spec of the anymcpapp dependency
  --base-url <url>       static: where the files will be served (for the printed config)
  --force                scaffold/static: write into a non-empty directory
  -h, --help             show this help
  -v, --version          show the version

Examples:
  npx anymcpapp counter.widget.json                      # stdio (Claude Desktop, VS Code, ...)
  npx anymcpapp --http --port 3001 counter.widget.json   # http://127.0.0.1:3001/mcp
  npx anymcpapp scaffold cloudflare counter.widget.json  # ./anymcpapp-cloudflare
  npx anymcpapp static --out docs counter.widget.json    # GitHub Pages from /docs
  npx anymcpapp https://you.github.io/repo/widgets.json  # serve published widgets (stdio)
`;

async function main() {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 20) {
    throw new Error(`Node.js >= 20 is required (found ${process.versions.node}). With nvm: nvm install 22 && nvm use 22`);
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      http: { type: "boolean", default: false },
      host: { type: "string", default: process.env.HOST ?? "127.0.0.1" },
      port: { type: "string", default: process.env.PORT ?? "3001" },
      "public-url": { type: "string", default: process.env.PUBLIC_URL },
      name: { type: "string" },
      out: { type: "string" },
      anymcpapp: { type: "string" },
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
    const [target, ...specs] = rest;
    if (!TARGETS.includes(target as Target)) throw new Error(`scaffold: choose a target from ${TARGETS.join(", ")}`);
    if (!specs.length) throw new Error("scaffold: give at least one widget");
    const result = await scaffold({
      target: target as Target,
      specs,
      out: values.out,
      name: values.name,
      anymcpappSpec: values.anymcpapp,
      force: values.force,
    });
    console.log(`Wrote ${result.dir} (widgets: ${result.widgets.join(", ")})\n\nNext:\n${result.nextSteps}`);
    return;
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
