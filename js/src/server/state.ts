/**
 * Server-side widget state for the npx server (platform-neutral: no Node APIs).
 *
 * The npx server runs no widget code, so "state" is a mirror of the view's model: the view sends
 * its changes over `anymcpapp_comm`, the model reads them with `anymcpapp_get_state`, and the
 * model's `anymcpapp_set_state` changes are queued as `pending` until the view's next comm or
 * `sync` round trip picks them up. Records are plain JSON (binary values as base64 buffers), so
 * any key-value store can hold them.
 */
import { putBuffers, removeBuffers } from "../buffers.ts";
import type { EncodedBuffers } from "../protocol.ts";

/** A state object with binary values pulled out as base64 buffers (JSON-safe). */
export interface EncodedState extends EncodedBuffers {
  state: Record<string, unknown>;
}

export interface InstanceRecord {
  widget: string;
  /** The latest known state (the view's changes and the model's). */
  state: EncodedState;
  /** Keys set by the model that the view has not received yet. */
  pending: EncodedState | null;
}

/**
 * Where the npx server keeps widget instances. Methods may be sync or async. Keys are
 * `<scope hash>:<instance id>`: the server scopes every record to the connection or user that
 * displayed it, so one store can safely serve everyone.
 */
export interface StateStore {
  get(key: string): Promise<InstanceRecord | undefined | null> | InstanceRecord | undefined | null;
  set(key: string, record: InstanceRecord): Promise<void> | void;
}

/**
 * In-process store, least recently used instances evicted first. Right for stdio and single-process
 * HTTP servers. Serverless platforms may run many short-lived instances; there, use a shared store
 * (`keyValueStore`) so `anymcpapp_set_state` finds instances created elsewhere.
 */
export function memoryStore({ maxInstances = 1000 } = {}): StateStore {
  const items = new Map<string, InstanceRecord>();
  return {
    get(instance) {
      const rec = items.get(instance);
      if (!rec) return undefined;
      items.delete(instance);
      items.set(instance, rec); // most recently used last
      return structuredClone(rec);
    },
    set(instance, record) {
      items.delete(instance);
      items.set(instance, structuredClone(record));
      while (items.size > maxInstances) items.delete(items.keys().next().value!);
    },
  };
}

/** A string key-value store, e.g. a Cloudflare Workers KV namespace. */
export interface KeyValue {
  get(key: string): Promise<string | null | undefined>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<unknown>;
}

/**
 * A `StateStore` on any string key-value store with expiry. Cloudflare KV fits directly
 * (`keyValueStore(env.ANYMCPAPP_STATE)`); wrap others (Redis, DynamoDB, ...) in `{ get, put }`.
 * Writes are last-writer-wins across processes.
 */
export function keyValueStore(kv: KeyValue, { prefix = "anymcpapp:", ttlSeconds = 7 * 24 * 3600 } = {}): StateStore {
  return {
    async get(instance) {
      const text = await kv.get(prefix + instance);
      return text ? (JSON.parse(text) as InstanceRecord) : undefined;
    },
    async set(instance, record) {
      await kv.put(prefix + instance, JSON.stringify(record), { expirationTtl: ttlSeconds });
    },
  };
}

export function decodeState(enc: EncodedState | null | undefined): Record<string, unknown> {
  if (!enc) return {};
  const state = structuredClone(enc.state ?? {});
  putBuffers(state, enc.buffer_paths ?? [], enc.buffers ?? []);
  return state;
}

export function encodeState(state: Record<string, unknown>): EncodedState {
  return removeBuffers(state);
}

/** JSON view of a state for the model, binary values elided. */
export function describeEncoded(enc: EncodedState): Record<string, unknown> {
  const state: any = structuredClone(enc.state ?? {});
  for (const path of enc.buffer_paths ?? []) {
    let obj = state;
    for (const key of path.slice(0, -1)) obj = obj?.[key];
    if (obj) obj[path[path.length - 1]] = "<binary>";
  }
  return state;
}
