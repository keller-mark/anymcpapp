/**
 * Widget specs (the ones `npx anymcpapp` accepts) loaded into manifests with their sources, and
 * written back out as `widgets/<name>.widget.json` (+ `.js`/`.css` for local sources).
 *
 * A port of the Python package's `anymcpapp._scaffold` (load_widgets, widget_files): keep the two
 * in sync. Shared with @anymcpapp/mcpb, which bundles this file.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { pyJson } from "./templates.ts";

/** A local source's text, or a URL. */
export type Source = { url: string } | { text: string };

/** A manifest, with `esm` / `css` as sources. */
export interface Widget {
  name: string;
  esm: Source;
  css?: Source;
  description?: string;
  inputSchema?: unknown;
  initialState?: unknown;
  csp?: unknown;
  modelContext?: unknown;
}

const NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const ANY_OBJECT_SCHEMA = { type: "object", properties: {}, additionalProperties: true };
const MANIFEST_KEYS = ["inputSchema", "initialState", "csp", "modelContext"] as const;

/** Lowercase letters, digits and dashes: valid as a Worker, stack, project or function name. */
export function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "anymcpapp";
}

const isHref = (s: string) => s.startsWith("http://") || s.startsWith("https://");
const resolveNpm = (ref: string) => (ref.startsWith("npm:") ? `https://cdn.jsdelivr.net/npm/${ref.slice(4)}` : ref);
/** Like Python's `read_text()`: universal newlines. */
const readText = (path: string) => readFileSync(path, "utf-8").replace(/\r\n?/g, "\n");
const isFile = (p: string) => existsSync(p) && statSync(p).isFile();
const isDir = (p: string) => existsSync(p) && statSync(p).isDirectory();

export function toolName(ref: string): string {
  let base = (isHref(ref) ? new URL(ref).pathname : ref).replace(/\/+$/, "").split("/").pop() ?? "";
  base = base.replace(/\.widget\.json$|\.json$|\.m?js$/, "");
  return base.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 64) || "widget";
}

function entries(data: unknown): unknown[] {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object" && Array.isArray((data as { widgets?: unknown }).widgets)) {
    return (data as { widgets: unknown[] }).widgets;
  }
  return [data];
}

function fromManifest(m: unknown, where: string, source: (ref: string) => Source): Widget {
  if (!m || typeof m !== "object" || Array.isArray(m) || !(m as Record<string, unknown>).esm) {
    throw new Error(`${where}: "esm" is required`);
  }
  const r = m as Record<string, unknown>;
  const w: Widget = { name: (r.name as string) || toolName(where), esm: source(r.esm as string) };
  if (r.description) w.description = r.description as string;
  if (r.css) w.css = source(r.css as string);
  for (const k of MANIFEST_KEYS) if (k in r) w[k] = r[k];
  return w;
}

function loadFile(path: string): Widget[] {
  const source = (ref: string): Source => {
    ref = resolveNpm(ref);
    if (isHref(ref)) return { url: ref };
    const f = resolve(dirname(path), ref);
    if (!isFile(f)) throw new Error(`${path}: file not found: ${f}`);
    return { text: readText(f) };
  };
  const out: Widget[] = [];
  for (const entry of entries(JSON.parse(readText(path)))) {
    if (typeof entry === "string") out.push(...loadFile(resolve(dirname(path), entry)));
    else out.push(fromManifest(entry, path, source));
  }
  return out;
}

async function loadUrl(url: string): Promise<Widget[]> {
  let data: unknown;
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`HTTP Error ${res.status}: ${res.statusText}`);
    data = await res.json();
  } catch (e) {
    throw new Error(`could not fetch ${url}: ${e instanceof Error ? e.message : e}`);
  }
  const out: Widget[] = [];
  for (const entry of entries(data)) {
    if (typeof entry === "string") out.push(...(await loadUrl(new URL(resolveNpm(entry), url).href)));
    else out.push(fromManifest(entry, url, (ref) => ({ url: new URL(resolveNpm(ref), url).href })));
  }
  return out;
}

/** The same widget specs `npx anymcpapp` accepts. */
export async function loadWidgets(specs: string[]): Promise<Widget[]> {
  const widgets: Widget[] = [];
  for (const spec of specs) {
    const ref = resolveNpm(spec);
    if (isHref(ref)) {
      if (new URL(ref).pathname.endsWith(".json")) widgets.push(...(await loadUrl(ref)));
      else widgets.push({ name: toolName(ref), esm: { url: ref }, inputSchema: ANY_OBJECT_SCHEMA });
    } else if (isDir(spec)) {
      const found = readdirSync(spec).filter((f) => f.endsWith(".widget.json")).sort();
      if (!found.length) throw new Error(`no *.widget.json manifests in ${spec}`);
      for (const f of found) widgets.push(...loadFile(resolve(spec, f)));
    } else if (!isFile(spec)) {
      throw new Error(`file not found: ${spec}`);
    } else if (extname(spec) === ".json") {
      widgets.push(...loadFile(resolve(spec)));
    } else {
      widgets.push({ name: toolName(spec), esm: { text: readText(spec) }, inputSchema: ANY_OBJECT_SCHEMA });
    }
  }
  if (!widgets.length) throw new Error("no widgets given");
  const seen = new Set<string>();
  for (const w of widgets) {
    if (typeof w.name !== "string" || !NAME_PATTERN.test(w.name)) {
      throw new Error(`invalid widget name '${w.name}' (use letters, digits, _ and -)`);
    }
    if (seen.has(w.name)) throw new Error(`duplicate widget name ${w.name}`);
    if ("inputSchema" in w && ((w.inputSchema || {}) as { type?: unknown }).type !== "object") {
      throw new Error(`widget ${w.name}: inputSchema must have type "object"`);
    }
    seen.add(w.name);
  }
  return widgets;
}

/** `widgets/<name>.widget.json` (+ `.js`/`.css` for local sources; URLs stay URLs). */
export function widgetFiles(widgets: Widget[]): Record<string, string> {
  const files: Record<string, string> = {};
  for (const w of widgets) {
    const ref = (src: Source, ext: string): string => {
      if ("url" in src) return src.url;
      files[`widgets/${w.name}.${ext}`] = src.text;
      return `./${w.name}.${ext}`;
    };
    const manifest: Record<string, unknown> = { name: w.name, esm: ref(w.esm, "js") };
    if (w.description) manifest.description = w.description;
    if (w.css) manifest.css = ref(w.css, "css");
    for (const k of MANIFEST_KEYS) if (k in w) manifest[k] = w[k];
    files[`widgets/${w.name}.widget.json`] = pyJson(manifest, 2) + "\n";
  }
  return files;
}

/** Write `files` (relative path -> content) under `dir`. */
export function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const f = join(dir, rel);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, content, "utf-8");
  }
}
