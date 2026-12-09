import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { rewriteForInline, UnsupportedModuleError } from "../src/rewrite.ts";

// Rewritten modules are written inside the project so Vitest can import them.
const dir = join(import.meta.dirname, ".tmp-rewrite");
mkdirSync(dir, { recursive: true });
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

/** Rewrite, then run the result as a module (stands in for an injected inline <script type=module>). */
async function run(source: string): Promise<Record<string, any>> {
  const id = `t${n++}`;
  const registry = "__test_registry__";
  const exports = new Promise<Record<string, any>>((resolve) => {
    ((globalThis as any)[registry] ??= {})[id] = resolve;
  });
  const file = join(dir, `${id}.mjs`);
  writeFileSync(file, await rewriteForInline(source, registry, id));
  await import(/* @vite-ignore */ file);
  return exports;
}

describe("rewriteForInline", () => {
  it("handles `export default <object>` (the canonical AFM shape)", async () => {
    const ns = await run(`function render({ el }) { return "r"; }\nexport default { render };`);
    expect(ns.default.render({})).toBe("r");
  });

  it("handles anonymous default functions (AFM factory form)", async () => {
    const ns = await run(`export default async () => ({ render() { return 42; } });`);
    expect((await ns.default()).render()).toBe(42);
  });

  it("keeps named default declarations as declarations", async () => {
    const ns = await run(`export default function widget() { return "w"; }\nconst again = widget();\nexport { again };`);
    expect(ns.default()).toBe("w");
    expect(ns.again).toBe("w");
  });

  it("handles default classes and `export { x as default }`", async () => {
    expect((await run(`export default class Foo { x() { return 1; } }`)).default.name).toBe("Foo");
    expect((await run(`const r = { render() {} };\nexport { r as default };`)).default).toHaveProperty("render");
  });

  it("collects named exports (deprecated `export function render`)", async () => {
    const ns = await run(`export function render() { return "named"; }\nexport const a = 1, b = 2;`);
    expect(ns.render()).toBe("named");
    expect([ns.a, ns.b]).toEqual([1, 2]);
  });

  it("does not touch `export default` inside strings or comments", async () => {
    const ns = await run(`const s = "export default nope"; // export default also nope\nexport default { s };`);
    expect(ns.default.s).toBe("export default nope");
  });

  it("rejects re-exports with a clear error", async () => {
    await expect(rewriteForInline(`export * from "./x.js";`, "r", "i")).rejects.toBeInstanceOf(UnsupportedModuleError);
  });
});
