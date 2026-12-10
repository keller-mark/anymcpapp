import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANY_OBJECT_SCHEMA,
  loadWidgets,
  main,
  PROXY_LIMITS,
  PUSH_TARGETS,
  pyJson,
  renderTarget,
  scaffold,
  slug,
  TARGETS,
  VERSION,
} from "../src/index.ts";
import { ESM, hasUv, python, specs as makeSpecs, tmp, tree } from "./helpers.ts";

const ENTRIES: Record<string, string[]> = {
  cloudflare: ["src/worker.js", "wrangler.jsonc"],
  aws: ["src/lambda.js", "template.yaml", "samconfig.toml"],
  vercel: ["api/mcp.js", "vercel.json"],
  netlify: ["netlify/functions/mcp.mjs", "netlify.toml"],
  deno: ["main.js", "deno.json"],
  gcp: ["index.js", ".gcloudignore"],
};

let dir: string;
let specs: string[];
beforeEach(() => {
  dir = tmp();
  specs = makeSpecs(dir);
});

const read = (...p: string[]) => readFileSync(join(dir, ...p), "utf-8");
const jsonc = (text: string) => JSON.parse(text.split("\n").filter((l) => !l.trim().startsWith("//")).join("\n"));

describe("scaffold", () => {
  it("targets are the template directories", () => {
    expect(TARGETS).toEqual(Object.keys(ENTRIES).sort());
  });

  it.each(Object.keys(ENTRIES))("generates a %s project", async (target) => {
    const files = await scaffold(target, specs, join(dir, "out"), { anymcpapp: "file:../anymcpapp.tgz" });
    for (const f of ["package.json", "README.md", ".gitignore", "src/app.js", "public/index.html", "widgets/counter.widget.json",
      "widgets/counter.js", "widgets/counter.css", "widgets/remote.widget.json", ...ENTRIES[target]]) {
      expect(existsSync(join(dir, "out", f)), f).toBe(true);
    }
    expect(Object.keys(files).some((f) => f.endsWith(".jinja"))).toBe(false);
    const pkg = JSON.parse(read("out", "package.json"));
    expect(pkg.name).toBe("anymcpapp-counter");
    expect(pkg.dependencies.anymcpapp).toBe("file:../anymcpapp.tgz");
    expect(pkg.scripts.widgets).toBe("anymcpapp bundle widgets --out src/widgets.generated.js");
    const readme = read("out", "README.md");
    expect(readme).toContain("- `counter`: A counter: caf");
    expect(readme).not.toMatch(/Second line|\{%|\{\{/);
    expect(read("out", "widgets/counter.js")).toBe(ESM);
    expect(JSON.parse(read("out", "widgets/remote.widget.json"))).toEqual({
      name: "remote",
      esm: "https://cdn.jsdelivr.net/npm/some-widget@1.0.0/dist/index.js",
      modelContext: false,
    });
  });

  it("is stateless by default and states opt in", async () => {
    await scaffold("cloudflare", specs, join(dir, "a"));
    expect(read("a", "src/app.js")).not.toMatch(/state:|push:/);
    expect(jsonc(read("a", "wrangler.jsonc")).durable_objects).toBeUndefined();
    await scaffold("cloudflare", specs, join(dir, "b"), { push: true });
    const app = read("b", "src/app.js");
    expect(app).toContain("import { createAnyMcpApp, durableObjectStore, durableObjectPushHub } from \"anymcpapp\";");
    expect(app).toContain("push: durableObjectPushHub(env.ANYMCPAPP)");
    await scaffold("deno", specs, join(dir, "c"), { state: true, proxy: true });
    expect(read("c", "src/app.js")).toContain("import { createAnyMcpApp, memoryStore, FETCH_COMMAND, fetchProxy } from \"anymcpapp\";");
    expect(read("c", "src/app.js")).toContain(`maxRequests: ${PROXY_LIMITS.deno[0]},`);
  });

  it("validates options", async () => {
    await expect(scaffold("vercel", specs, join(dir, "v"), { push: true })).rejects.toThrow("--push needs");
    expect(existsSync(join(dir, "v"))).toBe(false);
    await expect(scaffold("cloudflare", specs, join(dir, "c"), { allowSharedState: true })).rejects.toThrow("--allow-shared-state needs --state");
    await expect(scaffold("cloudflare", specs, join(dir, "c"), { localState: true, state: true })).rejects.toThrow("mutually exclusive");
    await scaffold("cloudflare", specs, join(dir, "c"));
    await expect(scaffold("cloudflare", specs, join(dir, "c"))).rejects.toThrow("not empty");
    await scaffold("cloudflare", specs, join(dir, "c"), { force: true, name: "My Widget!" });
    expect(read("c", "wrangler.jsonc")).toContain('"name": "my-widget"');
    expect(() => renderTarget("heroku", {})).toThrow("unknown target");
  });

  it("loads other specs", async () => {
    writeFileSync(join(dir, "plot.js"), ESM);
    const widgets = await loadWidgets([join(dir, "plot.js"), "npm:pkg@1/dist/scatter.mjs"]);
    expect(widgets.map((w) => w.name)).toEqual(["plot", "scatter"]);
    expect(widgets[0]).toMatchObject({ esm: { text: ESM }, inputSchema: ANY_OBJECT_SCHEMA });
    expect(widgets[1].esm).toEqual({ url: "https://cdn.jsdelivr.net/npm/pkg@1/dist/scatter.mjs" });
    await expect(loadWidgets([join(dir, "plot.js"), join(dir, "plot.js")])).rejects.toThrow("duplicate");
    await expect(loadWidgets([join(dir, "missing.js")])).rejects.toThrow("file not found");
  });

  it("slugs and writes JSON like Python", () => {
    expect(slug("Counter_Widget")).toBe("counter-widget");
    expect(slug("--")).toBe("anymcpapp");
    expect(pyJson({ a: [1, "é", null], b: {}, c: [] })).toBe('{"a": [1, "\\u00e9", null], "b": {}, "c": []}');
    expect(pyJson({ a: [1, { b: true }] }, 2)).toBe('{\n  "a": [\n    1,\n    {\n      "b": true\n    }\n  ]\n}');
  });
});

describe("cli", () => {
  let log: string[];
  let err: string[];
  beforeEach(() => {
    log = [];
    err = [];
    vi.spyOn(console, "log").mockImplementation((...a) => void log.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
  });
  afterEach(() => vi.restoreAllMocks());

  it("scaffolds and warns about shared state", async () => {
    expect(await main(["cloudflare", ...specs, "--push", "--allow-shared-state", "--out", join(dir, "c")])).toBe(0);
    expect(log.join("\n")).toContain("npm run widgets");
    expect(err.join("\n")).toContain("WARNING: --allow-shared-state makes this deployment UNSAFE");
    err = [];
    expect(await main(["cloudflare", ...specs, "--state", "--out", join(dir, "c2")])).toBe(0);
    expect(err.join("\n")).toContain("anonymous\n  callers get stateless widgets");
  });

  it("reports errors", async () => {
    expect(await main(["vercel", ...specs, "--push", "--out", join(dir, "v")])).toBe(1);
    expect(err.join("\n")).toContain("error: --push needs");
    expect(await main(["heroku", ...specs])).toBe(2);
    expect(await main(["cloudflare", ...specs, "--bogus"])).toBe(2);
  });
});

describe("anymcpapp scaffold", () => {
  it("runs this package from the anymcpapp CLI", () => {
    const cli = join(import.meta.dirname, "..", "..", "..", "dist", "cli.js");
    if (!existsSync(cli)) return; // needs the anymcpapp build
    const res = spawnSync(process.execPath, [cli, "scaffold", "gcp", ...specs, "--out", join(dir, "g")], { encoding: "utf-8" });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("npm run widgets");
    expect(existsSync(join(dir, "g", "index.js"))).toBe(true);
  });
});

// The Python package renders the same templates: both must write the same files.
const COMBOS: [string, Record<string, boolean>][] = [
  ...TARGETS.map((t): [string, Record<string, boolean>] => [t, {}]),
  ...TARGETS.map((t): [string, Record<string, boolean>] => [t, { state: true, proxy: true }]),
  ...TARGETS.map((t): [string, Record<string, boolean>] => [t, { local_state: true }]),
  ...PUSH_TARGETS.map((t): [string, Record<string, boolean>] => [t, { push: true, allow_shared_state: true, proxy: true }]),
];

describe.runIf(hasUv())("parity with the Python package", () => {
  it("writes the same files as anymcpapp scaffold (Python)", async () => {
    const jobs = COMBOS.map(([target, flags], i) => ({ target, flags, out: join(dir, `py-${i}`) }));
    python(
      `import json, sys
from pathlib import Path
from anymcpapp import _scaffold as sc
d = json.load(sys.stdin)
for j in d["jobs"]:
    sc.scaffold(j["target"], d["specs"], Path(j["out"]), name="parity", anymcpapp="^9.9.9", **j["flags"])`,
      { specs, jobs },
    );
    for (const [i, [target, flags]] of COMBOS.entries()) {
      await scaffold(target, specs, join(dir, `js-${i}`), {
        name: "parity",
        anymcpapp: "^9.9.9",
        state: flags.state,
        push: flags.push,
        proxy: flags.proxy,
        localState: flags.local_state,
        allowSharedState: flags.allow_shared_state,
      });
      expect(tree(join(dir, `js-${i}`)), `${target} ${JSON.stringify(flags)}`).toEqual(tree(join(dir, `py-${i}`)));
    }
  });

  it("defaults to the anymcpapp release with the same version", () => {
    const py = python(`from anymcpapp import _scaffold as sc; print(sc.default_anymcpapp_spec())`, null).trim();
    expect(py).toBe(`^${VERSION}`);
  });
});
