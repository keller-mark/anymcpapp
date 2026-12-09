// @vitest-environment node
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { createAnyMcpApp } from "../src/server/server.ts";
import { bundleWidgets, expandSpecs, slug } from "../src/server/bundle.ts";

const dir = join(import.meta.dirname, ".tmp-bundle");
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

it("slugs names", () => {
  expect(slug("Counter_Widget")).toBe("counter-widget");
  expect(slug("--")).toBe("anymcpapp");
});
