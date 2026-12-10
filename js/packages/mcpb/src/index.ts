/**
 * `npx anymcpapp mcpb` (or `npx @anymcpapp/mcpb`): build a double-clickable MCP Bundle (.mcpb) for
 * Claude Desktop from anymcpapp widgets.
 *
 *     anymcpapp mcpb node   <widget...> [--state | --push | --local-state] [--proxy] [--out FILE] [options]
 *     anymcpapp mcpb python <widget...> [--push] [--with PKG ...] [--out FILE] [options]
 *
 * A port of the Python package's `anymcpapp._mcpb` (`uvx anymcpapp mcpb`):
 * keep the two in sync. Both render the same templates (`templates/mcpb/` in the anymcpapp
 * repository); test/parity.test.ts checks that they build the same bundles.
 *
 * `node` bundles the frontend-only server (the anymcpapp npm package this one depends on) with
 * esbuild into one file, `server/index.mjs`, which Claude Desktop runs with its built-in Node.js.
 * `python` bundles the Python server as an MCPB `uv` server: the host installs anymcpapp from PyPI
 * (the release matching this one, or `--anymcpapp REQUIREMENT`) and `--with` packages with uv.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { build as esbuild } from "esbuild";
import { zipSync } from "fflate";
import { pyJson, render, VERSION } from "../../scaffold/src/templates.ts";
import { loadWidgets, slug, widgetFiles, writeFiles, type Widget } from "../../scaffold/src/widgets.ts";

export { VERSION };

const CLASS_REF = /^(?:[^:]+\.py:[\w.]+|[\w.]+:[\w.]+)$/;

export const isClassRef = (spec: string) => CLASS_REF.test(spec) && !spec.startsWith("npm:");

/**
 * A --with requirement that names a path on this machine: `.`, `./pkg`, `/abs/pkg`, `C:\pkg`,
 * `~/pkg`, `pkg @ file:///...`, or `-e ...`. It won't exist on the user's machine.
 */
const LOCAL_REQ = /^\s*(-e\b|\.{1,2}($|[/\\])|[/~]|[A-Za-z]:[/\\]|file:)|@\s*file:/;

/** The --with requirements that point at local files (PyPI names, versions and URLs are fine). */
export const nonPortable = (requirements: string[]) => requirements.filter((r) => LOCAL_REQ.test(r));

export interface McpbOptions {
  out?: string;
  name?: string;
  displayName?: string;
  description?: string;
  author?: string;
  version?: string;
  icon?: string;
  state?: boolean;
  push?: boolean;
  localState?: boolean;
  syncInterval?: number;
  proxy?: boolean;
  /** python: extra dependencies. */
  with?: string[];
  /** python: extra files or directories to bundle (importable by scripts and module:Class widgets). */
  include?: string[];
  /** python: the anymcpapp requirement the host installs (default anymcpapp==<this version>). */
  anymcpapp?: string;
}

export function defaultAuthor(): string {
  try {
    return execFileSync("git", ["config", "user.name"], { encoding: "utf-8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim() || "anymcpapp";
  } catch {
    return "anymcpapp";
  }
}

type Tool = { name: string; description: string };

export function manifest(kind: string, name: string, opts: McpbOptions, tools: Tool[], toolsGenerated: boolean): Record<string, unknown> {
  const m: Record<string, unknown> = {
    manifest_version: kind === "node" ? "0.3" : "0.4",
    name,
    display_name: opts.displayName || name,
    version: opts.version ?? "0.1.0",
    description: opts.description || (tools.length ? `Interactive widgets: ${tools.map((t) => t.name).join(", ")}` : "Interactive widgets"),
    author: { name: opts.author || defaultAuthor() },
    server:
      kind === "node"
        ? {
            type: "node",
            entry_point: "server/index.mjs",
            mcp_config: { command: "node", args: ["${__dirname}/server/index.mjs"] },
          }
        : {
            type: "uv",
            entry_point: "server/main.py",
            mcp_config: { command: "uv", args: ["run", "--directory", "${__dirname}", "server/main.py"] },
          },
    compatibility: {
      platforms: ["darwin", "win32", "linux"],
      runtimes: kind === "node" ? { node: ">=20.0.0" } : { python: ">=3.10" },
    },
    keywords: ["anywidget", "mcp-apps", "widgets"],
  };
  if (tools.length) m.tools = tools;
  if (toolsGenerated) m.tools_generated = true;
  if (opts.icon) m.icon = "icon.png";
  return m;
}

export const toolEntries = (widgets: Widget[]): Tool[] =>
  widgets.map((w) => ({ name: w.name, description: (w.description || `Display the ${w.name} widget.`).split("\n")[0] }));

export interface StateOptions {
  state: boolean;
  push: boolean;
  local_state: boolean;
  proxy: boolean;
  sync_interval_ms: number | null;
}

/** The state / sync / proxy options of a bundle, validated like `npx anymcpapp` and `anymcpapp scaffold`. */
export function stateOptions(kind: string, opts: McpbOptions): StateOptions {
  let { state = false } = opts;
  const { push = false, localState = false, proxy = false } = opts;
  const syncIntervalMs = opts.syncInterval ?? null;
  if (localState && (state || push)) {
    throw new Error("--local-state is mutually exclusive with --state and --push (pick browser-local or server-side state)");
  }
  if (syncIntervalMs !== null && syncIntervalMs < 0) throw new Error("--sync-interval must be >= 0 (0: never poll)");
  if (kind === "python") {
    if (localState) {
      throw new Error("--local-state is for node bundles: the Python server always keeps widget state server-side, in its process");
    }
    if (proxy) {
      throw new Error("--proxy is for node bundles: with the Python server, fetch in an @anywidget.experimental.command instead");
    }
    state = true;
  }
  if (syncIntervalMs !== null && !(state || push)) throw new Error("--sync-interval needs server-side state (--state or --push)");
  return { state: state || push, push, local_state: localState, proxy, sync_interval_ms: syncIntervalMs };
}

const posix = (p: string) => p.split(sep).join("/");

async function buildNode(specs: string[], stage: string, name: string, opts: McpbOptions) {
  const options = stateOptions("node", opts);
  const classes = specs.filter(isClassRef);
  if (classes.length) {
    throw new Error(
      `${classes[0]} is a Python class: export it first (uvx anymcpapp export ${classes[0]} --out widgets) ` +
        "and bundle the widgets/ directory, or build a python bundle",
    );
  }
  if (opts.anymcpapp) {
    throw new Error("--anymcpapp: node bundles from @anymcpapp/mcpb bundle the anymcpapp it depends on (use the @anymcpapp/mcpb release you need)");
  }
  const require = createRequire(import.meta.url);
  const widgets = await loadWidgets(specs);
  const src = mkdtempSync(join(tmpdir(), "anymcpapp-mcpb-"));
  try {
    writeFiles(src, render("mcpb", ["node"], {
      ...options,
      name,
      widgets,
      dist_index: posix(require.resolve("anymcpapp")),
      dist_runtime: posix(require.resolve("anymcpapp/runtime-source")),
      dist_node: posix(require.resolve("anymcpapp/node")),
    }));
    await esbuild({
      entryPoints: [join(src, "server", "entry.mjs")],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node20",
      logLevel: "warning",
      outfile: join(stage, "server", "index.mjs"),
      // Some dependencies call require(); give the ESM output one.
      banner: {
        js: "import { createRequire as __anymcpappRequire } from 'node:module'; const require = __anymcpappRequire(import.meta.url);",
      },
    });
  } finally {
    rmSync(src, { recursive: true, force: true });
  }
  return manifest("node", name, opts, toolEntries(widgets), false);
}

const IGNORED = (name: string) => name === "__pycache__" || name.endsWith(".pyc") || name.startsWith(".");

async function buildPython(specs: string[], stage: string, name: string, opts: McpbOptions) {
  const options = stateOptions("python", opts);
  const server = join(stage, "server");
  const requirement = opts.anymcpapp || `anymcpapp==${VERSION}`;
  const local: string[] = [];
  const other: string[] = [];
  const plain: string[] = [];
  for (const spec of specs) {
    if (!isClassRef(spec)) {
      plain.push(spec);
      continue;
    }
    const i = spec.lastIndexOf(":");
    const [target, cls] = [spec.slice(0, i), spec.slice(i + 1)];
    if (target.endsWith(".py")) {
      if (!existsSync(target) || !statSync(target).isFile()) throw new Error(`file not found: ${target}`);
      mkdirSync(join(server, "widgets"), { recursive: true });
      copyFileSync(target, join(server, "widgets", basename(target)));
      local.push(`widgets/${basename(target)}:${cls}`);
    } else {
      other.push(spec); // an installed module: needs --with <package>
    }
  }
  for (const extra of opts.include ?? []) {
    if (!existsSync(extra)) throw new Error(`--include: not found: ${extra}`);
    const dest = join(server, "widgets", basename(resolve(extra)));
    mkdirSync(dirname(dest), { recursive: true });
    if (statSync(extra).isDirectory()) {
      cpSync(extra, dest, { recursive: true, filter: (f) => f === extra || !IGNORED(basename(f)) });
    } else {
      copyFileSync(extra, dest);
    }
  }
  let widgets: Widget[] = [];
  if (plain.length) {
    widgets = await loadWidgets(plain);
    writeFiles(server, widgetFiles(widgets)); // server/widgets/<name>.widget.json (+ .js/.css)
    local.push("widgets");
  }
  const withs = opts.with ?? [];
  for (const req of nonPortable(withs)) {
    console.error(
      `warning: --with '${req}' is a local path: it isn't in the bundle, so installing the bundle will fail. ` +
        "Publish the package to PyPI (or a git host) and use its name or a `pkg @ git+https://...` URL, " +
        "or bundle the code with --include.",
    );
  }
  writeFiles(stage, render("mcpb", ["python"], {
    name,
    version: opts.version ?? "0.1.0",
    vendored: false,
    dependencies: [requirement, ...withs],
    local_specs: local,
    other_specs: other,
    serve_options: [
      ...(options.push ? ["--push"] : []),
      ...(options.sync_interval_ms !== null ? ["--sync-interval", String(options.sync_interval_ms)] : []),
    ],
  }));
  // Class-based widgets' tools are only known once Python imports them.
  const hasClasses = local.length + other.length > (plain.length ? 1 : 0);
  return manifest("python", name, opts, toolEntries(widgets), hasClasses);
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? filesUnder(join(dir, d.name)) : [join(dir, d.name)],
  );
}

/** Build a `kind` ("node" or "python") bundle of the widgets `specs`: the path of the .mcpb. */
export async function build(kind: string, specs: string[], opts: McpbOptions = {}): Promise<string> {
  if (kind !== "node" && kind !== "python") throw new Error(`unknown kind '${kind}' (choose from node, python)`);
  const first = isClassRef(specs[0]) ? specs[0].slice(specs[0].lastIndexOf(":") + 1) : specs[0];
  const name = slug(opts.name || `anymcpapp-${parse(first).name.replace(/\.widget$/, "")}`);
  const out = resolve(opts.out || `${name}.mcpb`);
  const stage = mkdtempSync(join(tmpdir(), "anymcpapp-mcpb-"));
  try {
    const m = await (kind === "node" ? buildNode : buildPython)(specs, stage, name, opts);
    if (opts.icon) copyFileSync(opts.icon, join(stage, "icon.png"));
    writeFileSync(join(stage, "manifest.json"), pyJson(m, 2) + "\n");
    const entries: Record<string, Uint8Array> = {};
    for (const f of filesUnder(stage).sort()) entries[posix(relative(stage, f))] = readFileSync(f);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, zipSync(entries, { level: 6 }));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return out;
}

export const USAGE = `usage: anymcpapp mcpb [-h] [--out OUT] [--name NAME] [--display-name DISPLAY_NAME] [--description DESCRIPTION]
                      [--author AUTHOR] [--version VERSION] [--icon ICON] [--state] [--push] [--local-state]
                      [--sync-interval MS] [--proxy] [--with PKG] [--include PATH] [--anymcpapp SPEC]
                      {node,python} widgets [widgets ...]

Build a double-clickable .mcpb bundle of anymcpapp widgets.

positional arguments:
  {node,python}         node: frontend-only (npx); python: the Python server
  widgets               manifests, directories, .js files, URLs, npm: specs; python also takes script.py:Class
                        / module:Class

options:
  -h, --help            show this help message and exit
  --out OUT             output file (default <name>.mcpb)
  --name NAME           bundle and server name (default anymcpapp-<first widget>)
  --display-name DISPLAY_NAME
                        name shown in Claude Desktop
  --description DESCRIPTION
                        bundle description
  --author AUTHOR       author name (default: git config user.name)
  --version VERSION     bundle version (default 0.1.0)
  --icon ICON           PNG icon
  --state               node: server-side state, kept in the server process, so the model can change
                        displayed widgets in place (anymcpapp_get_state/_set_state); views poll. python:
                        always on
  --push                with --state (implied): views hold a WebSocket to the server (127.0.0.1, a free
                        port) and sync when the model changes their widget, instead of polling
  --local-state         node: keep each widget's state in the user's browser (localStorage, under its
                        instance id) so it survives a page reload; nothing is stored server-side. Not
                        with --state/--push
  --sync-interval MS    with server-side state: how often views poll for the model's changes (default
                        2000; 0: never; with --push, only while the socket is down)
  --proxy               node: views can have the server fetch public https URLs their CSP blocks
                        (experimental.invoke("anymcpapp_fetch", ...))
  --with PKG            python: extra dependency (repeatable), e.g. numpy or your widget package
  --include PATH        python: extra file or directory to bundle, importable by scripts and
                        module:Class widgets (e.g. your widget package's directory)
  --anymcpapp SPEC      python: the anymcpapp requirement the host installs (default
                        anymcpapp==${VERSION})
`;

/** The command line: `anymcpapp mcpb <kind> <widget...> [options]`. Returns the exit code. */
export async function main(argv: string[]): Promise<number> {
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        out: { type: "string" },
        name: { type: "string" },
        "display-name": { type: "string" },
        description: { type: "string" },
        author: { type: "string" },
        version: { type: "string", default: "0.1.0" },
        icon: { type: "string" },
        state: { type: "boolean", default: false },
        push: { type: "boolean", default: false },
        "local-state": { type: "boolean", default: false },
        "sync-interval": { type: "string" },
        proxy: { type: "boolean", default: false },
        with: { type: "string", multiple: true, default: [] },
        include: { type: "string", multiple: true, default: [] },
        anymcpapp: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (e) {
    console.error(`${USAGE}\nerror: ${e instanceof Error ? e.message : e}`);
    return 2;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const usageError = (message: string) => {
    console.error(`${USAGE}\nerror: ${message}`);
    return 2;
  };
  const [kind, ...specs] = positionals;
  if (!kind || !specs.length) return usageError("the following arguments are required: kind, widgets");
  if (kind !== "node" && kind !== "python") return usageError(`argument kind: invalid choice: '${kind}' (choose from node, python)`);
  const syncInterval = values["sync-interval"];
  if (syncInterval !== undefined && !/^[+-]?\d+$/.test(syncInterval.trim())) {
    return usageError(`argument --sync-interval: invalid int value: '${syncInterval}'`);
  }
  if ((values.with.length || values.include.length) && kind !== "python") {
    return usageError("--with and --include only apply to python bundles");
  }
  let out: string;
  try {
    out = await build(kind, specs, {
      out: values.out,
      name: values.name,
      displayName: values["display-name"],
      description: values.description,
      author: values.author,
      version: values.version,
      icon: values.icon,
      state: values.state,
      push: values.push,
      localState: values["local-state"],
      syncInterval: syncInterval === undefined ? undefined : Number(syncInterval),
      proxy: values.proxy,
      with: values.with,
      include: values.include,
      anymcpapp: values.anymcpapp,
    });
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : e}`);
    return 1;
  }
  console.log(`Wrote ${out}\nDouble-click it (or drag it into Claude Desktop → Settings → Extensions) to install.`);
  return 0;
}
