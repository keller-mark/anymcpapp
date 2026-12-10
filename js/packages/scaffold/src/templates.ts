/**
 * The Jinja templates of `anymcpapp scaffold` and `anymcpapp mcpb`, rendered with nunjucks.
 *
 * One set of templates (`templates/` at the root of the anymcpapp repository) is rendered by both
 * these npm packages and the Python package (Jinja2), so they stick to the syntax both engines
 * share: no list `+`, no `is not`. The package build copies them into `dist/templates/`; from a
 * checkout's sources they are read from the repository directly.
 *
 * Shared with @anymcpapp/mcpb, which bundles this file.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import nunjucks from "nunjucks";

const HERE = dirname(fileURLToPath(import.meta.url));

/** This package's version (the npm and Python anymcpapp packages share version numbers). */
export const VERSION: string = createRequire(import.meta.url)("../package.json").version;

/** `serverless` or `mcpb`: `dist/templates` in a built package, else the repository's `templates/<kind>`. */
export function templatesDir(kind: string): string {
  for (const dir of [join(HERE, "templates"), join(HERE, "..", "..", "..", "..", "templates", kind)]) {
    if (existsSync(dir)) return dir;
  }
  throw new Error(`anymcpapp's ${kind} templates are missing (run the package build: pnpm run build)`);
}

/** `json.dumps(value, indent=indent)` as Python writes it: `", "` / `": "` separators, ASCII only. */
export function pyJson(value: unknown, indent?: number | null, level = 0): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") {
    return JSON.stringify(value).replace(/[\u0080-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  }
  if (typeof value !== "object") return JSON.stringify(value) ?? "null";
  const entries: string[] = Array.isArray(value)
    ? value.map((v) => pyJson(v, indent, level + 1))
    : Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${pyJson(k)}: ${pyJson(v, indent, level + 1)}`);
  const [open, close] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];
  if (!entries.length) return open + close;
  if (indent == null) return open + entries.join(", ") + close;
  const pad = " ".repeat(indent * (level + 1));
  return `${open}\n${pad}${entries.join(`,\n${pad}`)}\n${" ".repeat(indent * level)}${close}`;
}

function walk(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const p = join(dir, name);
      return statSync(p).isDirectory() ? walk(p) : name.endsWith(".jinja") ? [p] : [];
    });
}

const posix = (p: string) => p.split(sep).join("/");

/**
 * Render every `*.jinja` under `<kind>/<base>` for each base in order (later bases win): output
 * path (minus `.jinja`) -> content.
 */
export function render(kind: string, bases: string[], context: Record<string, unknown>): Record<string, string> {
  const root = templatesDir(kind);
  const env = new nunjucks.Environment(new nunjucks.FileSystemLoader(root, { noCache: true }), {
    autoescape: false,
    throwOnUndefined: true,
  });
  // `{{ x | json }}` and `{{ x | json(indent=2) }}`: nunjucks passes keyword arguments as an object.
  env.addFilter("json", (value: unknown, opts?: number | { indent?: number }) =>
    pyJson(value, typeof opts === "object" ? opts?.indent : opts),
  );
  const files: Record<string, string> = {};
  for (const base of bases) {
    for (const path of walk(join(root, base))) {
      const out = posix(relative(join(root, base), path)).replace(/\.jinja$/, "");
      files[out] = env.render(posix(relative(root, path)), context);
    }
  }
  return files;
}
