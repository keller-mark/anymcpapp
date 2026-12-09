/**
 * `anymcpapp static`: write widgets as plain static files for GitHub Pages, S3, or any static host.
 * Users then run the generic local server against the published index:
 *
 *   npx -y anymcpapp https://you.github.io/my-widgets/widgets.json
 *
 * Nothing runs server-side. The MCP server is the published `anymcpapp` npm package on each
 * user's machine (stdio), and the view imports the widget ESM/CSS from the static host.
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve as resolvePath } from "node:path";
import { resolveWidgets, slug, writeWidgetFiles, type ResolvedWidget } from "./scaffold.ts";
import { DEFAULT_CDNS, importOrigins } from "./widget.ts";

export const INDEX_FILE = "widgets.json";

export interface StaticOptions {
  specs: string[];
  /** Output directory (default `site`). For GitHub Pages without a workflow, use `docs`. */
  out?: string;
  /** MCP server name in the generated client config (default: first widget's name). */
  name?: string;
  /** Where the files will be served from, e.g. `https://you.github.io/my-widgets/` (only used for the printed instructions). */
  baseUrl?: string;
  force?: boolean;
}

export interface StaticResult {
  dir: string;
  files: string[];
  widgets: string[];
  name: string;
  nextSteps: string;
}

/**
 * Absolute-URL imports in an inlined ESM are not visible to the server once it is served by URL,
 * so declare them in the manifest's CSP now (beyond the CDNs every widget already gets).
 */
function withImportCsp(w: ResolvedWidget): ResolvedWidget {
  if (!("text" in w.esm)) return w;
  const extra = importOrigins(w.esm.text).filter((o) => !DEFAULT_CDNS.includes(o));
  if (!extra.length) return w;
  const merge = (xs?: string[]) => [...new Set([...(xs ?? []), ...extra])].sort();
  return { ...w, csp: { ...w.csp, resourceDomains: merge(w.csp?.resourceDomains), connectDomains: merge(w.csp?.connectDomains) } };
}

const escapeHtml = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** Client config snippets for a published index URL. Shared by index.html (in-browser) and the CLI. */
export function clientConfigs(name: string, indexUrl: string): Record<string, string> {
  const args = ["-y", "anymcpapp", indexUrl];
  const server = { command: "npx", args };
  return {
    "Claude Desktop (claude_desktop_config.json) / Cursor (.cursor/mcp.json)": JSON.stringify({ mcpServers: { [name]: server } }, null, 2),
    "Claude Code": `claude mcp add ${name} -- npx ${args.join(" ")}`,
    "VS Code (.vscode/mcp.json)": JSON.stringify({ servers: { [name]: { type: "stdio", ...server } } }, null, 2),
  };
}

function indexHtml(name: string, widgets: ResolvedWidget[]): string {
  const items = widgets
    .map((w) => `<li><code>${escapeHtml(w.name)}</code>${w.description ? ` — ${escapeHtml(w.description.split("\n")[0])}` : ""}</li>`)
    .join("\n    ");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(name)}: MCP App widgets</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 46rem; margin: 2rem auto; padding: 0 1rem; }
  pre { padding: .75rem; border-radius: 6px; background: color-mix(in srgb, currentColor 8%, transparent); overflow-x: auto; }
  code { font-size: .9em; }
</style>
</head>
<body>
<h1>${escapeHtml(name)}</h1>
<p>Interactive widgets for AI assistants (<a href="https://modelcontextprotocol.io/extensions/apps">MCP Apps</a>).
  To use them, add this local MCP server to your client. It needs <a href="https://nodejs.org">Node.js</a> 20 or newer.</p>
<p>Widgets:</p>
<ul>
    ${items}
</ul>
<div id="configs"><p>Index: <code>${INDEX_FILE}</code> next to this page.</p></div>
<p>Then ask the assistant to show one of the widgets. Served by
  <a href="https://www.npmjs.com/package/anymcpapp">anymcpapp</a>; nothing runs on this site.</p>
<script type="module">
  const configs = ${clientConfigs.toString()};
  const url = new URL(${JSON.stringify(INDEX_FILE)}, location.href).href;
  const root = document.getElementById("configs");
  root.replaceChildren();
  for (const [label, text] of Object.entries(configs(${JSON.stringify(name)}, url))) {
    const h = document.createElement("h3");
    h.textContent = label;
    const pre = document.createElement("pre");
    pre.textContent = text;
    root.append(h, pre);
  }
</script>
</body>
</html>
`;
}

export async function exportStatic(options: StaticOptions): Promise<StaticResult> {
  const widgets = (await resolveWidgets(options.specs)).map(withImportCsp);
  const name = slug(options.name ?? widgets[0].name);
  const dir = resolvePath(options.out ?? "site");
  if (existsSync(dir) && readdirSync(dir).length && !options.force) {
    throw new Error(`${dir} is not empty (pass --force to write into it anyway)`);
  }
  const files: Record<string, string> = {
    ...writeWidgetFiles(widgets, ""),
    [INDEX_FILE]: `${JSON.stringify({ widgets: widgets.map((w) => `./${w.name}.widget.json`) }, null, 2)}\n`,
    "index.html": indexHtml(name, widgets),
    // GitHub Pages: serve files as-is (no Jekyll processing).
    ".nojekyll": "",
  };
  for (const [path, content] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(resolvePath(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }

  const rel = relative(process.cwd(), dir);
  const shown = !rel ? "." : rel.startsWith("..") ? dir : rel;
  const indexUrl = options.baseUrl
    ? new URL(INDEX_FILE, options.baseUrl.endsWith("/") ? options.baseUrl : `${options.baseUrl}/`).href
    : `https://<where-you-host-${shown}>/${INDEX_FILE}`;
  const snippets = Object.entries(clientConfigs(name, indexUrl))
    .map(([label, text]) => `${label}:\n${text}`)
    .join("\n\n");
  const nextSteps = `Publish ${shown}/ on any static host that sends CORS headers, for example:
- GitHub Pages: commit it as docs/ and choose Settings → Pages → "Deploy from a branch" → /docs
  (or publish it with actions/upload-pages-artifact).
- S3 / R2 / GCS: upload it and allow GET from any origin (CORS).
${shown}/index.html shows each client's config with the real URL. Users add:

${snippets}

Check the published index with: npx anymcpapp --http ${indexUrl}`;
  return { dir, files: Object.keys(files).sort(), widgets: widgets.map((w) => w.name), name, nextSteps };
}
