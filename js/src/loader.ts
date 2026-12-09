/**
 * Load a widget's ESM and CSS from a URL or a string, choosing whichever mechanism the host's
 * CSP allows (see DESIGN.md §6-7):
 *
 *   url  -> import(url)                      (needs the origin in _meta.ui.csp.resourceDomains)
 *   text -> import(blob: URL)                (anywidget's loader; works on Claude.ai, basic-host)
 *        -> inline <script type=module> + export rewrite   (spec-strict CSP fallback)
 */
import type { Source } from "./protocol.ts";
import { rewriteForInline } from "./rewrite.ts";

export type ModuleNamespace = Record<string, any>;
export type LoadMethod = "url" | "blob" | "inline";

const REGISTRY = "__anymcpapp_modules__";
let counter = 0;

async function importBlob(text: string): Promise<ModuleNamespace> {
  const url = URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
  try {
    return await import(/* @vite-ignore */ /* webpackIgnore: true */ url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function importInline(text: string, timeoutMs: number): Promise<ModuleNamespace> {
  const id = `m${Date.now().toString(36)}_${counter++}`;
  const registry = ((globalThis as any)[REGISTRY] ??= {});
  const loaded = new Promise<ModuleNamespace>((resolve) => {
    registry[id] = (ns: ModuleNamespace) => {
      delete registry[id];
      resolve(ns);
    };
  });
  const source = await rewriteForInline(text, REGISTRY, id);
  const script = document.createElement("script");
  script.type = "module";
  script.textContent = source;
  // Module evaluation errors are reported to window.onerror, not to the script element.
  const failed = new Promise<never>((_, reject) => {
    const onError = (e: ErrorEvent) => {
      if (e.filename === location.href || e.filename === "") {
        window.removeEventListener("error", onError);
        reject(e.error ?? new Error(e.message));
      }
    };
    window.addEventListener("error", onError);
    loaded.finally(() => window.removeEventListener("error", onError));
  });
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(
      () => reject(new Error(`inline module did not run within ${timeoutMs}ms (blocked by CSP, or still loading its imports)`)),
      timeoutMs,
    ),
  );
  document.head.appendChild(script);
  try {
    return await Promise.race([loaded, failed, timeout]);
  } finally {
    script.remove();
  }
}

export interface LoadedModule {
  module: ModuleNamespace;
  method: LoadMethod;
}

export async function loadModule(source: Source, { inlineTimeoutMs = 30_000 } = {}): Promise<LoadedModule> {
  if ("url" in source) {
    return { module: await import(/* @vite-ignore */ /* webpackIgnore: true */ source.url), method: "url" };
  }
  let blobError: unknown;
  try {
    return { module: await importBlob(source.text), method: "blob" };
  } catch (e) {
    blobError = e;
  }
  try {
    return { module: await importInline(source.text, inlineTimeoutMs), method: "inline" };
  } catch (inlineError) {
    throw new AggregateError([blobError, inlineError], "[anymcpapp] could not load widget ESM (blob import and inline module both failed)");
  }
}

/** Insert (or replace) the widget's stylesheet. */
export function loadCss(source: Source | null | undefined, id: string): void {
  const existing = document.getElementById(id);
  if (!source) {
    existing?.remove();
    return;
  }
  let el: HTMLElement;
  if ("url" in source) {
    el = Object.assign(document.createElement("link"), { rel: "stylesheet", href: source.url });
  } else {
    el = document.createElement("style");
    el.textContent = source.text;
  }
  el.id = id;
  if (existing) existing.replaceWith(el);
  else document.head.appendChild(el);
}
