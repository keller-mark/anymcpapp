#!/usr/bin/env node
// Runs `anymcpapp [your options] <this package's *.widget.json>`, e.g.
//   npx -y anymcpapp-example-bar-chart                       # stdio (Claude Desktop, Claude Code, ...)
//   npx -y anymcpapp-example-bar-chart --http --port 3001    # http://127.0.0.1:3001/mcp
//   npx -y anymcpapp-example-bar-chart static --out site     # static files for GitHub Pages
//   npx -y anymcpapp-example-bar-chart scaffold cloudflare   # a serverless project (any `anymcpapp scaffold` target)
//   npx -y anymcpapp-example-bar-chart mcpb node             # a Claude Desktop bundle (anymcpapp-example-bar-chart.mcpb)
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = createRequire(import.meta.url)("./package.json");
// The anymcpapp CLI sits next to the package's main entry (dist/index.js -> dist/cli.js).
const cli = join(dirname(createRequire(import.meta.url).resolve("anymcpapp")), "cli.js");

const [first, ...rest] = process.argv.slice(2);
const command = ["static", "bundle", "scaffold", "mcpb"].includes(first) ? first : undefined;
const args = command ? rest : process.argv.slice(2);
// The server, scaffolded project or bundle is named after this package unless --name is given.
const hasName = args.some((a) => a === "--name" || a.startsWith("--name="));
const name = command !== "static" && command !== "bundle" && !hasName ? ["--name", pkg.name] : [];
process.argv = [process.argv[0], cli, ...(command ? [command] : []), ...name, ...args, here];
await import(pathToFileURL(cli).href);
