/**
 * Node-only helpers: turn CLI widget specs (manifest files, ESM files, URLs, npm specifiers) into
 * WidgetDefinitions, and serve an AnyMcpApp over stdio or HTTP.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { basename, dirname, extname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { toNodeHandler } from "@modelcontextprotocol/node";
import type { Source } from "../protocol.ts";
import type { AnyMcpApp } from "./server.ts";
import { ANY_OBJECT_SCHEMA, isHref, resolveNpmSpecifier, type CspDomains, type JsonSchema, type WidgetDefinition } from "./widget.ts";

/** On-disk widget manifest (`*.widget.json`); see README. Paths are relative to the manifest. */
export interface WidgetManifest {
  name: string;
  description?: string;
  esm: string;
  css?: string;
  inputSchema?: JsonSchema;
  initialState?: Record<string, unknown>;
  csp?: CspDomains;
  modelContext?: boolean;
}

/** `{url}` for URLs / npm: specifiers; `{text}` (re-read on every call, so edits show up) for files. */
function sourceFor(ref: string, baseDir: string): Source | (() => Source) {
  const resolved = resolveNpmSpecifier(ref);
  if (isHref(resolved)) return { url: resolved };
  const path = resolvePath(baseDir, ref);
  if (!existsSync(path)) throw new Error(`file not found: ${path}`);
  return () => ({ text: readFileSync(path, "utf-8") });
}

function toolName(file: string): string {
  return basename(file).replace(/\.widget\.json$|\.json$|\.m?js$/, "").replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 64) || "widget";
}

/**
 * A widget index (`widgets.json`): a list of manifests and/or paths/URLs of manifests, relative to
 * the index. `anymcpapp static` writes one.
 */
export interface WidgetIndex {
  widgets: (WidgetManifest | string)[];
}

type ManifestFile = WidgetManifest | WidgetIndex | (WidgetManifest | string)[];

function manifestEntries(data: ManifestFile): (WidgetManifest | string)[] {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object" && Array.isArray((data as WidgetIndex).widgets)) return (data as WidgetIndex).widgets;
  return [data as WidgetManifest];
}

function fromManifest(m: WidgetManifest, where: string, source: (ref: string) => WidgetDefinition["esm"]): WidgetDefinition {
  if (!m || typeof m !== "object" || !m.esm) throw new Error(`${where}: "esm" is required`);
  return {
    name: m.name ?? toolName(where),
    description: m.description,
    esm: source(m.esm),
    css: m.css ? source(m.css) : null,
    inputSchema: m.inputSchema,
    initialState: m.initialState,
    csp: m.csp,
    modelContext: m.modelContext,
  };
}

/** Widgets from a local manifest or index file (relative paths resolve against the file). */
export function loadManifestFile(path: string): WidgetDefinition[] {
  const file = resolvePath(path);
  const data = JSON.parse(readFileSync(file, "utf-8")) as ManifestFile;
  const base = dirname(file);
  return manifestEntries(data).flatMap((entry) =>
    typeof entry === "string" ? loadManifestFile(resolvePath(base, entry)) : [fromManifest(entry, file, (ref) => sourceFor(ref, base))],
  );
}

/** A single local manifest (`*.widget.json`). */
export function loadManifest(path: string): WidgetDefinition {
  const defs = loadManifestFile(path);
  if (defs.length !== 1) throw new Error(`${path}: expected one widget, found ${defs.length}`);
  return defs[0];
}

function isJsonRef(ref: string): boolean {
  const path = isHref(ref) ? new URL(ref).pathname : ref;
  return extname(path) === ".json";
}

/**
 * Widgets from a manifest or index URL (e.g. on GitHub Pages). Relative `esm`/`css` resolve
 * against the manifest URL and are delivered by URL, so the view imports them from that host
 * (which must send CORS headers; GitHub Pages does).
 */
export async function loadRemoteManifest(url: string, fetchImpl: typeof fetch = fetch): Promise<WidgetDefinition[]> {
  let res: Response;
  try {
    res = await fetchImpl(url, { headers: { Accept: "application/json" } });
  } catch (e) {
    throw new Error(`could not fetch ${url}: ${e instanceof Error ? e.message : e}`);
  }
  if (!res.ok) throw new Error(`could not fetch ${url}: HTTP ${res.status}`);
  const data = (await res.json()) as ManifestFile;
  const out: WidgetDefinition[] = [];
  for (const entry of manifestEntries(data)) {
    if (typeof entry === "string") out.push(...(await loadRemoteManifest(new URL(resolveNpmSpecifier(entry), url).href, fetchImpl)));
    else out.push(fromManifest(entry, new URL(url).pathname, (ref) => ({ url: new URL(resolveNpmSpecifier(ref), url).href })));
  }
  return out;
}

/**
 * A CLI widget spec: `widget.json` manifest, a local `.js`/`.mjs` AFM file, an `https://` URL,
 * or `npm:pkg@version/path.js`. Non-manifest specs accept any object as initial state.
 */
export function loadWidgetSpec(spec: string): WidgetDefinition {
  if (extname(spec) === ".json") return loadManifest(spec);
  const resolved = resolveNpmSpecifier(spec);
  const name = toolName(isHref(resolved) ? new URL(resolved).pathname : spec);
  return {
    name,
    esm: sourceFor(spec, process.cwd()),
    inputSchema: ANY_OBJECT_SCHEMA,
  };
}

/** Widget specs, with directories expanded to the `*.widget.json` manifests inside them. */
export function expandSpecs(specs: string[]): string[] {
  const out: string[] = [];
  for (const spec of specs) {
    if (!isHref(spec) && existsSync(spec) && statSync(spec).isDirectory()) {
      const found = readdirSync(spec).filter((f) => f.endsWith(".widget.json")).sort();
      if (!found.length) throw new Error(`no *.widget.json manifests in ${spec}`);
      out.push(...found.map((f) => join(spec, f)));
    } else {
      out.push(spec);
    }
  }
  return out;
}

/**
 * Every widget named by CLI specs: local manifests / index files / directories, AFM files, ESM
 * URLs, `npm:` specifiers, and manifest or index URLs (`https://you.github.io/widgets/widgets.json`).
 */
export async function loadWidgets(specs: string[], fetchImpl: typeof fetch = fetch): Promise<WidgetDefinition[]> {
  const out: WidgetDefinition[] = [];
  for (const spec of expandSpecs(specs)) {
    const resolved = resolveNpmSpecifier(spec);
    if (isHref(resolved) && isJsonRef(resolved)) out.push(...(await loadRemoteManifest(resolved, fetchImpl)));
    else if (!isHref(resolved) && isJsonRef(spec)) out.push(...loadManifestFile(spec));
    else out.push(loadWidgetSpec(spec));
  }
  return out;
}

/** The bundled view runtime shipped next to this file in dist/. */
export function readRuntimeJs(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [resolvePath(here, "anymcpapp.js"), resolvePath(here, "../../dist/anymcpapp.js")]) {
    if (existsSync(candidate)) return readFileSync(candidate, "utf-8");
  }
  throw new Error("view runtime (anymcpapp.js) not found; run `pnpm run build`");
}

export async function serveStdio(app: AnyMcpApp): Promise<void> {
  await app.createServer().connect(new StdioServerTransport());
}

export function serveHttp(app: AnyMcpApp, { host = "127.0.0.1", port = 3001 } = {}): Promise<ReturnType<typeof createHttpServer>> {
  const handler = toNodeHandler(app, { onerror: (e) => console.error("[anymcpapp]", e) });
  const server = createHttpServer((req, res) => {
    handler(req, res).catch((e) => {
      console.error("[anymcpapp]", e);
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}
