import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
export const PYTHON_PROJECT = join(ROOT, "python");

export const ESM = 'export default { render({ model, el }) { el.textContent = `${model.get("count")}`; } };\n';

export const tmp = (prefix = "anymcpapp-test-") => mkdtempSync(join(tmpdir(), prefix));

/** A manifest with local sources and a remote one (the fixtures of python/tests/test_scaffold.py). */
export function specs(dir: string): string[] {
  const src = join(dir, "src");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "counter.js"), ESM);
  writeFileSync(join(src, "counter.css"), "button { color: red; }\n");
  writeFileSync(
    join(src, "counter.widget.json"),
    JSON.stringify({
      name: "counter",
      description: "A counter: café ☕.\nSecond line.",
      esm: "./counter.js",
      css: "./counter.css",
      inputSchema: { type: "object", properties: { count: { type: "integer", default: 0 } } },
      initialState: { _private: 1, nested: { list: [1, "two", null, true], empty: {} } },
    }),
  );
  const remote = join(dir, "remote.widget.json");
  writeFileSync(remote, JSON.stringify({ name: "remote", esm: "npm:some-widget@1.0.0/dist/index.js", modelContext: false }));
  return [src, remote];
}

/** Every file under `dir`: relative path -> content. */
export function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out[relative(dir, p).split("\\").join("/")] = readFileSync(p, "utf-8");
    }
  };
  walk(dir);
  return out;
}

/** Whether the Python package can be run (`uv run --project python`), for the parity tests. */
export function hasUv(): boolean {
  if (process.env.ANYMCPAPP_SKIP_PARITY) return false;
  return spawnSync("uv", ["--version"]).status === 0;
}

/** Run `code` with the Python package (anymcpapp + jinja2), `input` as JSON on stdin: its stdout. */
export function python(code: string, input: unknown): string {
  return execFileSync("uv", ["run", "-q", "--project", PYTHON_PROJECT, "python", "-c", code], {
    input: JSON.stringify(input),
    encoding: "utf-8",
    timeout: 300_000,
  });
}
