/**
 * Opt-in WebSocket push for server-side state (platform-neutral: no Node APIs).
 *
 * With server-side state, a displayed view has to learn about changes the model made with
 * `anymcpapp_set_state`. By default it polls. On platforms whose free tier serves WebSockets
 * (Cloudflare Workers with Durable Objects: `durableObjectPushHub` in cloudflare.ts; Deno Deploy:
 * `memoryPushHub`), a `PushHub` lets the view hold a socket open instead, and the server rings it
 * when the model changes the widget.
 *
 * The socket is only a doorbell: the server sends `"sync"` and nothing else, and the view then
 * fetches the change over `anymcpapp_comm` as before (through the host, scoped like every other
 * call). No state ever travels over the socket, so it needs no authentication of its own. The
 * channel id in its URL is derived from the instance's scoped store key and is only given to the
 * view in its tool result.
 *
 * The view sends `"ping"` every 30 s while connected and the hub answers `"pong"` (keeps proxies
 * from closing idle sockets; on Cloudflare the answer comes without waking the Durable Object).
 */

/** Delivers "something changed" to the views subscribed to a channel. */
export interface PushHub {
  /** Answer a view's WebSocket upgrade request for `channel`. */
  accept(request: Request, channel: string): Response | Promise<Response>;
  /** Tell every view subscribed to `channel` to sync. */
  notify(channel: string): void | Promise<void>;
}

/** Text the hub sends to make a view sync. */
export const PUSH_SYNC = "sync";
export const PUSH_PING = "ping";
export const PUSH_PONG = "pong";
/** Push channels are 128 bits as 32 hex digits. */
export const PUSH_CHANNEL = /^[0-9a-f]{32}$/;

/** The parts of a server-side WebSocket the in-memory hub uses (Deno, Bun, web-standard). */
export interface ServerSocket {
  send(data: string): void;
  addEventListener(type: "message" | "close" | "error", listener: (event: any) => void): void;
}

export interface MemoryPushHubOptions {
  /**
   * Upgrade a request to a WebSocket. Default: `Deno.upgradeWebSocket` (Deno, Deno Deploy).
   * Elsewhere pass your platform's equivalent.
   */
  upgrade?: (request: Request) => { socket: ServerSocket; response: Response };
  /**
   * Name of a `BroadcastChannel` that relays notifications to the other isolates of the app, so
   * `anymcpapp_set_state` on one isolate reaches a view connected to another (Deno Deploy relays
   * `BroadcastChannel` across all of an app's isolates). Default `"anymcpapp-push"`; `false`:
   * this process only.
   */
  broadcastChannel?: string | false;
}

/**
 * A `PushHub` holding sockets in this process, optionally relaying notifications to other
 * isolates over a `BroadcastChannel`. Right for Deno Deploy (`memoryPushHub()`), and for any single
 * process that can upgrade a `Request` to a WebSocket.
 */
export function memoryPushHub(options: MemoryPushHubOptions = {}): PushHub {
  const upgrade =
    options.upgrade ??
    ((request: Request) => {
      const deno = (globalThis as any).Deno;
      if (!deno?.upgradeWebSocket) throw new Error("memoryPushHub: no WebSocket upgrade on this platform; pass `upgrade`");
      return deno.upgradeWebSocket(request);
    });
  const channels = new Map<string, Set<ServerSocket>>();
  const relayName = options.broadcastChannel ?? "anymcpapp-push";
  let relay: BroadcastChannel | null | undefined;

  function ring(channel: string): void {
    for (const socket of channels.get(channel) ?? []) {
      try {
        socket.send(PUSH_SYNC);
      } catch {
        // closing; its close event removes it
      }
    }
  }

  /** Created on first use, so a hub that is never used opens no channel. */
  function getRelay(): BroadcastChannel | null {
    if (relay !== undefined) return relay;
    relay = null;
    if (relayName !== false && typeof BroadcastChannel !== "undefined") {
      relay = new BroadcastChannel(relayName);
      relay.onmessage = (e) => {
        if (typeof e.data === "string" && PUSH_CHANNEL.test(e.data)) ring(e.data);
      };
      (relay as any).unref?.(); // Node: don't keep the process alive
    }
    return relay;
  }

  return {
    accept(request, channel) {
      getRelay(); // listen for notifications from other isolates
      const { socket, response } = upgrade(request);
      let set = channels.get(channel);
      if (!set) channels.set(channel, (set = new Set()));
      set.add(socket);
      const remove = () => {
        const s = channels.get(channel);
        s?.delete(socket);
        if (s?.size === 0) channels.delete(channel);
      };
      socket.addEventListener("close", remove);
      socket.addEventListener("error", remove);
      socket.addEventListener("message", (e: any) => {
        if (e?.data === PUSH_PING) {
          try {
            socket.send(PUSH_PONG);
          } catch {}
        }
      });
      return response;
    },
    notify(channel) {
      ring(channel);
      getRelay()?.postMessage(channel); // a BroadcastChannel never delivers to its own sender
    },
  };
}
