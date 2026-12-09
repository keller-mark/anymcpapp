/**
 * Strict-CSP fallback for loading an ES module from a *string*: hosts that follow the MCP Apps
 * spec CSP block `import(blob:)`/`import(data:)` but allow inline scripts ('unsafe-inline').
 * An inline <script type="module"> cannot export to its injector, so we rewrite the source to
 * hand its exports to a global registry instead.
 *
 * Uses the pure-JS (asm.js) build of es-module-lexer: the default build needs WebAssembly,
 * which the same strict CSP blocks.
 */
import { init, parse } from "es-module-lexer/js";

export class UnsupportedModuleError extends Error {}

/**
 * Rewrite `source` so that, when run as an inline module, it calls
 * `globalThis[registry][id](exports)` with an object of its exports (a snapshot, not live bindings).
 */
export async function rewriteForInline(source: string, registry: string, id: string): Promise<string> {
  await init;
  const [, exports] = parse(source);

  const edits: { start: number; end: number; text: string }[] = [];
  const entries: string[] = [];
  const DEFAULT_LOCAL = "__anymcpapp_default__";

  for (const e of exports as any[]) {
    if (e.typeOnly) continue;
    if (e.type === "reexport" || e.type === "reexport-all") {
      throw new UnsupportedModuleError(
        `re-exports ("export ... from ${JSON.stringify(e.from)}") are not supported when loading a widget from a string under a strict CSP; load it by URL instead`,
      );
    }
    if (e.type !== "direct") continue;
    if (e.name === "default") {
      const head = source.slice(e.exportStart, e.end); // "export default" or "export { x as default"
      const isExportDefaultKeyword = /^export\s+default$/.test(head);
      if (isExportDefaultKeyword && e.localName === undefined) {
        // export default <expression | anonymous function/class>
        edits.push({ start: e.exportStart, end: e.end, text: `const ${DEFAULT_LOCAL} =` });
        entries.push(`"default": ${DEFAULT_LOCAL}`);
      } else if (isExportDefaultKeyword) {
        // export default function foo() {} / export default class Foo {} -> keep the declaration
        edits.push({ start: e.exportStart, end: e.end, text: "" });
        entries.push(`"default": ${e.localName}`);
      } else {
        // export { x as default } (left in place: export statements are legal in an inline module)
        entries.push(`"default": ${e.localName}`);
      }
    } else if (e.localName !== undefined) {
      entries.push(`${JSON.stringify(e.name)}: ${e.localName}`);
    }
  }

  let out = source;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return `${out}\n;globalThis[${JSON.stringify(registry)}][${JSON.stringify(id)}]({ ${entries.join(", ")} });\n`;
}
