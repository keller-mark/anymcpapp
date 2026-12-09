/**
 * Widget definitions for the frontend-only server (platform-neutral: no Node APIs here, so the
 * same code runs under `npx anymcpapp` and in serverless runtimes such as Cloudflare Workers).
 */
import type { Source } from "../protocol.ts";

export type JsonSchema = Record<string, unknown>;

export interface CspDomains {
  resourceDomains?: string[];
  connectDomains?: string[];
  frameDomains?: string[];
  baseUriDomains?: string[];
}

export interface WidgetDefinition {
  /** Tool name: letters, digits, `_` and `-`. */
  name: string;
  /** Tool description shown to the model. */
  description?: string;
  /** The AFM module: `{ url }` (imported by the view) or `{ text }` (sent in the tool result). */
  esm: Source | (() => Source | Promise<Source>);
  /** Optional stylesheet. */
  css?: Source | null | (() => Source | null | Promise<Source | null>);
  /**
   * JSON Schema (type "object") for the tool's arguments, which become the widget's initial
   * state. `default`s fill in missing values. Default: any object.
   */
  inputSchema?: JsonSchema;
  /** Initial state not exposed as tool arguments (e.g. private traits). Arguments and schema defaults override it. */
  initialState?: Record<string, unknown>;
  /** Extra domains for the view's CSP (the widget fetching data, nested iframes, ...). */
  csp?: CspDomains;
  /** Mirror the user's changes into the model's context (default true). */
  modelContext?: boolean;
}

export const NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** CDNs commonly imported by hand-written AFM modules, declared in every widget's CSP. */
export const DEFAULT_CDNS = ["https://esm.sh", "https://cdn.jsdelivr.net", "https://unpkg.com"];

const IMPORT_ORIGIN = /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](https?:\/\/[^/"'\s]+)/g;

export function isHref(s: string): boolean {
  return s.startsWith("http://") || s.startsWith("https://");
}

export function originOf(url: string): string {
  return new URL(url).origin;
}

/** Origins of absolute-URL imports in an ESM source, e.g. `import * as d3 from "https://esm.sh/d3"`. */
export function importOrigins(esm: string): string[] {
  return [...new Set([...esm.matchAll(IMPORT_ORIGIN)].map((m) => m[1]))];
}

/** `npm:pkg@1.2.3/dist/widget.js` -> jsDelivr URL; other strings unchanged. */
export function resolveNpmSpecifier(spec: string): string {
  return spec.startsWith("npm:") ? `https://cdn.jsdelivr.net/npm/${spec.slice(4)}` : spec;
}

export const ANY_OBJECT_SCHEMA: JsonSchema = {
  type: "object",
  properties: {},
  additionalProperties: true,
};

/** Defaults declared in an object schema's properties. */
export function schemaDefaults(schema: JsonSchema | undefined): Record<string, unknown> {
  const props = (schema?.properties ?? {}) as Record<string, { default?: unknown }>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    if (v && typeof v === "object" && "default" in v) out[k] = structuredClone(v.default);
  }
  return out;
}

export function validateDefinition(def: WidgetDefinition): void {
  if (!NAME_PATTERN.test(def.name)) throw new Error(`invalid widget name ${JSON.stringify(def.name)} (use letters, digits, _ and -)`);
  if (!def.esm) throw new Error(`widget ${def.name}: missing esm`);
  const schema = def.inputSchema;
  if (schema && schema.type !== "object") throw new Error(`widget ${def.name}: inputSchema must have type "object"`);
}
