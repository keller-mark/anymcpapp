/**
 * Cloudflare Workers support for server-side state and WebSocket push, on Durable Objects (available
 * on the Workers Free plan with SQLite storage). One class, `AnyMcpAppDurableObject`, backs both:
 *
 *   - `durableObjectStore(ns)`: a `StateStore` with one object per stored widget instance;
 *   - `durableObjectPushHub(ns)`: a `PushHub` with one object per push channel, holding the views'
 *     sockets with the WebSocket Hibernation API (an idle object isn't billed for duration, and the
 *     views' pings are answered without waking it).
 *
 * Re-export the class from the worker's main module and declare it in `wrangler.jsonc`:
 *
 *   export { AnyMcpAppDurableObject } from "anymcpapp";
 *
 *   "durable_objects": { "bindings": [{ "name": "ANYMCPAPP", "class_name": "AnyMcpAppDurableObject" }] },
 *   "migrations": [{ "tag": "v1", "new_sqlite_classes": ["AnyMcpAppDurableObject"] }]
 *
 * No Cloudflare imports: the runtime's globals (`WebSocketPair`, `WebSocketRequestResponsePair`) are
 * looked up when used, so this module loads on any platform.
 */
import { PUSH_PING, PUSH_PONG, PUSH_SYNC, type PushHub } from "./push.ts";
import type { InstanceRecord, StateStore } from "./state.ts";

/** The parts of a Durable Object namespace binding (`env.ANYMCPAPP`) used here. */
export interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: any): { fetch(input: Request | string, init?: RequestInit): Promise<Response> };
}

/** The parts of a Durable Object's `ctx` (`DurableObjectState`) used here. */
export interface DurableObjectStateLike {
  storage: {
    get(key: string): Promise<unknown>;
    put(key: string, value: unknown): Promise<void>;
    deleteAll(): Promise<void>;
    setAlarm(scheduledTime: number): Promise<void>;
  };
  acceptWebSocket(ws: unknown): void;
  getWebSockets(): { send(data: string): void }[];
  setWebSocketAutoResponse?(pair: unknown): void;
}

// Requests from the worker to its objects (never reachable from outside: only stubs call them).
const DO_URL = "https://anymcpapp.do";

const stubFor = (ns: DurableObjectNamespaceLike, name: string) => ns.get(ns.idFromName(name));

/**
 * A `StateStore` on Durable Objects: each widget instance's record lives in its own object's
 * storage and is deleted `ttlSeconds` after its last write. Reads and writes of one instance are
 * strongly consistent, unlike KV, and the Free plan's 100,000 requests/day go much further than KV
 * Free's 1,000 writes/day (each user change is about two requests).
 */
export function durableObjectStore(namespace: DurableObjectNamespaceLike, { ttlSeconds = 7 * 24 * 3600 } = {}): StateStore {
  return {
    async get(key) {
      const res = await stubFor(namespace, `state:${key}`).fetch(`${DO_URL}/state`);
      if (res.status === 404) return undefined;
      if (!res.ok) throw new Error(`state read failed: ${res.status}`);
      return (await res.json()) as InstanceRecord;
    },
    async set(key, record) {
      const res = await stubFor(namespace, `state:${key}`).fetch(`${DO_URL}/state?ttl=${ttlSeconds}`, {
        method: "PUT",
        body: JSON.stringify(record),
      });
      if (!res.ok) throw new Error(`state write failed: ${res.status}`);
    },
  };
}

/** A `PushHub` on Durable Objects: one object per channel holds that channel's sockets. */
export function durableObjectPushHub(namespace: DurableObjectNamespaceLike): PushHub {
  return {
    accept(request, channel) {
      return stubFor(namespace, `push:${channel}`).fetch(request);
    },
    async notify(channel) {
      await stubFor(namespace, `push:${channel}`).fetch(`${DO_URL}/notify`, { method: "POST" });
    },
  };
}

/** The Durable Object class behind `durableObjectStore` and `durableObjectPushHub` (see the module docs). */
export class AnyMcpAppDurableObject {
  #ctx: DurableObjectStateLike;

  constructor(ctx: DurableObjectStateLike, _env?: unknown) {
    this.#ctx = ctx;
    const Pair = (globalThis as any).WebSocketRequestResponsePair;
    if (Pair && ctx.setWebSocketAutoResponse) ctx.setWebSocketAutoResponse(new Pair(PUSH_PING, PUSH_PONG));
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const [client, server] = Object.values(new (globalThis as any).WebSocketPair());
      this.#ctx.acceptWebSocket(server);
      return new Response(null, { status: 101, webSocket: client } as ResponseInit);
    }
    const url = new URL(request.url);
    if (url.pathname === "/notify" && request.method === "POST") {
      for (const ws of this.#ctx.getWebSockets()) {
        try {
          ws.send(PUSH_SYNC);
        } catch {}
      }
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/state" && request.method === "GET") {
      const record = await this.#ctx.storage.get("record");
      return record === undefined ? new Response(null, { status: 404 }) : Response.json(record);
    }
    if (url.pathname === "/state" && request.method === "PUT") {
      await this.#ctx.storage.put("record", await request.json());
      const ttl = Number(url.searchParams.get("ttl"));
      if (ttl > 0) await this.#ctx.storage.setAlarm(Date.now() + ttl * 1000);
      return new Response(null, { status: 204 });
    }
    return new Response("not found", { status: 404 });
  }

  /** The record's time to live has passed without a write: forget it. */
  async alarm(): Promise<void> {
    await this.#ctx.storage.deleteAll();
  }

  webSocketMessage(): void {}

  webSocketClose(ws: { close(code?: number, reason?: string): void }, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {}
  }
}
