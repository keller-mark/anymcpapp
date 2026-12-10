import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { unzipSync, strFromU8 } from "fflate";
import { beforeEach, describe, expect, it } from "vitest";
import { build, nonPortable, stateOptions, VERSION, type McpbOptions } from "../src/index.ts";
import { ESM, hasUv, python, ROOT, tmp } from "../../scaffold/test/helpers.ts";

const CHECK = join(ROOT, "js", "scripts", "check-stdio.mjs");

let dir: string;
let src: string;
beforeEach(() => {
  dir = tmp();
  src = join(dir, "src");
  mkdirSync(src);
  writeFileSync(join(src, "counter.js"), ESM);
  writeFileSync(
    join(src, "counter.widget.json"),
    JSON.stringify({
      name: "counter",
      description: "A counter.\nMore.",
      esm: "./counter.js",
      inputSchema: { type: "object", properties: { count: { type: "integer", default: 2 } } },
    }),
  );
  writeFileSync(join(src, "plain.js"), ESM);
  writeFileSync(join(src, "my_widgets.py"), "import anywidget\n\nclass Plot(anywidget.AnyWidget):\n    _esm = 'x'\n");
  writeFileSync(join(src, "helper_text.py"), `ESM = ${JSON.stringify(ESM)}\n`);
});

const opts = (o: McpbOptions = {}): McpbOptions => ({ author: "Test Author", version: "1.2.3", ...o });

function unzip(path: string): Record<string, string> {
  return Object.fromEntries(Object.entries(unzipSync(readFileSync(path))).map(([k, v]) => [k, strFromU8(v)]));
}

function checkStdio(...command: string[]): string {
  return execFileSync(process.execPath, [CHECK, "--cwd", dir, "--", ...command], { encoding: "utf-8", timeout: 120_000 });
}

describe("node bundles", () => {
  it("bundles the frontend-only server into one file", async () => {
    const out = await build("node", [join(src, "counter.widget.json"), join(src, "plain.js"), "npm:some-widget@1/dist/x.js"], opts({ out: join(dir, "w.mcpb") }));
    const files = unzip(out);
    expect(Object.keys(files).sort()).toEqual(["manifest.json", "server/index.mjs"]);
    const manifest = JSON.parse(files["manifest.json"]);
    expect(manifest).toMatchObject({
      manifest_version: "0.3",
      name: "anymcpapp-counter",
      version: "1.2.3",
      author: { name: "Test Author" },
      server: { mcp_config: { command: "node", args: ["${__dirname}/server/index.mjs"] } },
    });
    expect(manifest.tools).toEqual([
      { name: "counter", description: "A counter." },
      { name: "plain", description: "Display the plain widget." },
      { name: "x", description: "Display the x widget." },
    ]);
    const server = join(dir, "index.mjs");
    writeFileSync(server, files["server/index.mjs"]);
    expect(checkStdio(process.execPath, server)).toContain('counter(backend=false, state={"count":2})');
  });

  it.each([
    [{ push: true }, 'counter(backend=true, sync=2000, push, state={"count":2})'],
    [{ state: true, syncInterval: 750 }, 'counter(backend=true, sync=750, state={"count":2})'],
    [{ localState: true, proxy: true }, 'counter(backend=false, local_state, commands=anymcpapp_fetch, state={"count":2})'],
  ] as [McpbOptions, string][])("builds with %o", async (o, expected) => {
    const out = await build("node", [join(src, "counter.widget.json")], opts({ out: join(dir, "w.mcpb"), ...o }));
    const server = join(dir, "index.mjs");
    writeFileSync(server, unzip(out)["server/index.mjs"]);
    expect(checkStdio(process.execPath, server)).toContain(expected);
  });

  it("rejects Python classes", async () => {
    await expect(build("node", [`${src}/my_widgets.py:Plot`], opts())).rejects.toThrow("export it first");
  });
});

describe("options", () => {
  it.each([
    ["node", { localState: true, state: true }, "mutually exclusive"],
    ["node", { localState: true, push: true }, "mutually exclusive"],
    ["node", { syncInterval: 500 }, "needs server-side state"],
    ["node", { state: true, syncInterval: -1 }, ">= 0"],
    ["python", { localState: true }, "for node bundles"],
    ["python", { proxy: true }, "for node bundles"],
  ] as [string, McpbOptions, string][])("%s %o: %s", (kind, o, match) => {
    expect(() => stateOptions(kind, o)).toThrow(match);
  });

  it("validates", () => {
    expect(stateOptions("node", {})).toEqual({ state: false, push: false, local_state: false, proxy: false, sync_interval_ms: null });
    expect(stateOptions("node", { push: true }).state).toBe(true);
    expect(stateOptions("python", {}).state).toBe(true);
    expect(stateOptions("python", { syncInterval: 0 }).sync_interval_ms).toBe(0);
  });

  it("flags non-portable requirements", () => {
    const local = [".", "./pkg", "../pkg", "/abs/pkg", "~/pkg", "C:\\pkg", "-e ./pkg", "pkg @ file:///abs/pkg", "file:///x"];
    const portable = ["numpy", "numpy>=2", "my-pkg==1.2.3", "pkg @ git+https://github.com/me/pkg@v1",
      "pkg @ https://example.org/pkg-1.0-py3-none-any.whl", "pkg[extra]~=1.0"];
    expect(nonPortable([...local, ...portable])).toEqual(local);
  });
});

describe("python bundles", () => {
  it("depends on the matching anymcpapp release instead of vendoring it", async () => {
    const out = await build("python", [`${src}/my_widgets.py:Plot`, join(src, "counter.widget.json")],
      opts({ out: join(dir, "py.mcpb"), with: ["six"], include: [join(src, "helper_text.py")], push: true, syncInterval: 0 }));
    const files = unzip(out);
    expect(Object.keys(files).sort()).toEqual([
      "manifest.json", "pyproject.toml", "server/main.py", "server/widgets/counter.js", "server/widgets/counter.widget.json",
      "server/widgets/helper_text.py", "server/widgets/my_widgets.py",
    ]);
    const manifest = JSON.parse(files["manifest.json"]);
    expect(manifest).toMatchObject({ manifest_version: "0.4", tools_generated: true, server: { type: "uv" } });
    expect(files["pyproject.toml"]).toContain(`"anymcpapp==${VERSION}",\n    "six",`);
    expect(files["server/main.py"]).toContain('OPTIONS = ["--push", "--sync-interval", "0"]');
    expect(files["server/main.py"]).not.toContain("vendored");
  });
});

describe.runIf(hasUv())("parity with the Python package", () => {
  it("builds the same bundles as anymcpapp mcpb (Python)", async () => {
    const jobs: { kind: string; specs: string[]; opts: McpbOptions; py: Record<string, unknown> }[] = [
      { kind: "node", specs: [join(src, "counter.widget.json"), join(src, "plain.js")], opts: { push: true, proxy: true }, py: { push: true, proxy: true } },
      { kind: "node", specs: [join(src, "counter.widget.json")], opts: { localState: true, name: "Mine", displayName: "Mine é" }, py: { local_state: true, name: "Mine", display_name: "Mine é" } },
      {
        kind: "python",
        specs: [`${src}/my_widgets.py:Plot`, "pkg.mod:Widget", join(src, "counter.widget.json")],
        opts: { with: ["six", "./local"], include: [join(src, "helper_text.py")], syncInterval: 0, anymcpapp: "anymcpapp==9.9.9", description: "D" },
        py: { with_: ["six", "./local"], include: [join(src, "helper_text.py")], sync_interval: 0, anymcpapp: "anymcpapp==9.9.9", description: "D" },
      },
    ];
    const outs = jobs.map((_, i) => ({ js: join(dir, `js-${i}.mcpb`), py: join(dir, `py-${i}.mcpb`) }));
    python(
      `import argparse, json, sys
from anymcpapp import _mcpb as b
d = json.load(sys.stdin)
for j, out in zip(d["jobs"], d["outs"]):
    ns = argparse.Namespace(out=out["py"], name=None, display_name=None, description=None, author="A", version="1.0.0",
                            icon=None, with_=[], include=[], anymcpapp=None, state=False, push=False, local_state=False,
                            proxy=False, sync_interval=None)
    for k, v in j["py"].items():
        setattr(ns, k, v)
    b.build(j["kind"], j["specs"], ns)`,
      { jobs, outs },
    );
    for (const [i, job] of jobs.entries()) {
      await build(job.kind, job.specs, { ...job.opts, out: outs[i].js, author: "A", version: "1.0.0" });
      const [js, py] = [unzip(outs[i].js), unzip(outs[i].py)];
      expect(Object.keys(js).sort(), job.kind).toEqual(Object.keys(py).sort());
      for (const name of Object.keys(js)) {
        if (name === "server/index.mjs") continue; // esbuild output: embeds the paths it bundled from
        expect(js[name], `${job.kind} ${name}`).toBe(py[name]);
      }
    }
  });
});
