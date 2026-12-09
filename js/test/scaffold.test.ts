// @vitest-environment node
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { createAnyMcpApp } from "../src/server/server.ts";
import { bundleWidgets, expandSpecs, scaffold, slug, TARGETS } from "../src/server/scaffold.ts";

const dir = join(import.meta.dirname, ".tmp-scaffold");
rmSync(dir, { recursive: true, force: true });
mkdirSync(join(dir, "src"), { recursive: true });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const ESM = 'export default { render({ model, el }) { el.textContent = `${model.get("count")}`; } };\n';
writeFileSync(join(dir, "src/counter.js"), ESM);
writeFileSync(join(dir, "src/counter.css"), "button { color: red; }\n");
writeFileSync(
  join(dir, "src/counter.widget.json"),
  JSON.stringify({
    name: "counter",
    description: "A counter.",
    esm: "./counter.js",
    css: "./counter.css",
    inputSchema: { type: "object", properties: { count: { type: "integer", default: 0 } } },
    initialState: { _private: 1 },
  }),
);
const remote = join(dir, "remote.widget.json");
writeFileSync(remote, JSON.stringify({ name: "remote", esm: "npm:some-widget@1.0.0/dist/index.js", modelContext: false }));

describe("bundle", () => {
  it("expands directories to their manifests", () => {
    expect(expandSpecs([join(dir, "src"), remote])).toEqual([join(dir, "src/counter.widget.json"), remote]);
  });

  it("inlines local sources and keeps URLs", async () => {
    const out = join(dir, "bundle/widgets.generated.js");
    await bundleWidgets([join(dir, "src"), remote], out);
    const { widgets } = await import(pathToFileURL(out).href);
    expect(widgets).toEqual([
      {
        name: "counter",
        description: "A counter.",
        esm: { text: ESM },
        css: { text: "button { color: red; }\n" },
        inputSchema: { type: "object", properties: { count: { type: "integer", default: 0 } } },
        initialState: { _private: 1 },
      },
      { name: "remote", esm: { url: "https://cdn.jsdelivr.net/npm/some-widget@1.0.0/dist/index.js" }, modelContext: false },
    ]);
    // The generated module is what createAnyMcpApp consumes.
    expect(() => createAnyMcpApp(widgets, { runtimeJs: "" })).not.toThrow();
  });
});

describe("scaffold", () => {
  const entries: Record<string, string[]> = {
    cloudflare: ["src/worker.js", "wrangler.jsonc"],
    aws: ["src/lambda.js", "template.yaml", "samconfig.toml"],
    vercel: ["api/mcp.js", "vercel.json"],
    netlify: ["netlify/functions/mcp.mjs", "netlify.toml"],
    deno: ["main.js", "deno.json"],
    gcp: ["index.js", ".gcloudignore"],
  };

  for (const target of TARGETS) {
    it(`generates a ${target} project`, async () => {
      const out = join(dir, `out-${target}`);
      const result = await scaffold({ target, specs: [join(dir, "src/counter.widget.json"), remote], out, anymcpappSpec: "file:../anymcpapp.tgz" });
      for (const f of [
        "package.json",
        "README.md",
        ".gitignore",
        "src/app.js",
        "src/widgets.generated.js",
        "widgets/counter.widget.json",
        "widgets/counter.js",
        "widgets/counter.css",
        "widgets/remote.widget.json",
        ...entries[target],
      ]) {
        expect(existsSync(join(out, f)), f).toBe(true);
      }
      expect(result.widgets).toEqual(["counter", "remote"]);
      const pkg = JSON.parse(readFileSync(join(out, "package.json"), "utf-8"));
      expect(pkg.name).toBe("anymcpapp-counter");
      expect(pkg.dependencies.anymcpapp).toBe("file:../anymcpapp.tgz");
      expect(pkg.scripts.widgets).toBe("anymcpapp bundle widgets --out src/widgets.generated.js");
      // The copied widgets/ manifests regenerate the same bundle.
      const again = join(out, "regenerated.js");
      await bundleWidgets([join(out, "widgets")], again);
      expect(readFileSync(again, "utf-8")).toBe(readFileSync(join(out, "src/widgets.generated.js"), "utf-8"));
      expect(readFileSync(join(out, "widgets/remote.widget.json"), "utf-8")).toContain("https://cdn.jsdelivr.net/npm/some-widget");
    });
  }

  it("refuses to overwrite a non-empty directory", async () => {
    const out = join(dir, "out-cloudflare");
    await expect(scaffold({ target: "cloudflare", specs: [remote], out })).rejects.toThrow(/not empty/);
    await expect(scaffold({ target: "cloudflare", specs: [remote], out, force: true, name: "My Widget!" })).resolves.toBeTruthy();
    expect(readFileSync(join(out, "wrangler.jsonc"), "utf-8")).toContain('"name": "my-widget"');
  });

  it("slugs names", () => {
    expect(slug("Counter_Widget")).toBe("counter-widget");
    expect(slug("--")).toBe("anymcpapp");
  });
});
