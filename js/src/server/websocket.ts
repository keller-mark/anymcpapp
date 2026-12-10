/**
 * Node-only: a minimal server side of RFC 6455 WebSockets on a raw socket (from an `http.Server`
 * `upgrade` event), for push doorbells (push.ts). Node has a WebSocket client but no server, and
 * push needs little: short text frames out ("sync", "pong"), short text frames in ("ping"), and
 * the close handshake. Fragmented and oversized messages close the socket.
 */
import { createHash } from "node:crypto";
import type { Duplex } from "node:stream";
import type { ServerSocket } from "./push.ts";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/** Largest client frame accepted. Views only ever send "ping". */
const MAX_PAYLOAD = 4096;

const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

/** `Sec-WebSocket-Accept` for a client's `Sec-WebSocket-Key`. */
export function acceptKey(key: string): string {
  return createHash("sha1").update(key + GUID).digest("base64");
}

/** One unmasked server frame. */
function frame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const header = len < 126 ? Buffer.alloc(2) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  header[0] = 0x80 | opcode;
  if (len < 126) header[1] = len;
  else if (len < 65536) {
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export interface NodeServerSocket extends ServerSocket {
  close(code?: number): void;
}

/**
 * Answer the handshake on `socket` (a 101 response for the client's `Sec-WebSocket-Key`) and
 * return the socket as a `ServerSocket`. `head` is the first packet of the upgraded stream, as
 * given by Node's `upgrade` event.
 */
export function acceptWebSocket(socket: Duplex, key: string, head?: Buffer): NodeServerSocket {
  const listeners: Record<"message" | "close" | "error", ((event: any) => void)[]> = { message: [], close: [], error: [] };
  const emit = (type: "message" | "close" | "error", event: unknown) => {
    for (const l of listeners[type]) {
      try {
        l(event);
      } catch (e) {
        console.error("[anymcpapp] WebSocket listener failed", e);
      }
    }
  };
  let closed = false;
  let buf: Buffer = head?.length ? Buffer.from(head) : Buffer.alloc(0);

  const write = (data: Buffer) => {
    if (!socket.destroyed && socket.writable) socket.write(data);
  };
  const close = (code = 1000) => {
    if (closed) return;
    closed = true;
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code);
    write(frame(OP_CLOSE, payload));
    socket.end();
    // A peer that never answers the close frame doesn't hold the socket open.
    setTimeout(() => socket.destroy(), 1000).unref?.();
  };

  /** Parse whole frames off the front of `buf`. */
  const parse = () => {
    while (!closed && buf.length >= 2) {
      const fin = (buf[0] & 0x80) !== 0;
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        len = big > BigInt(MAX_PAYLOAD) ? MAX_PAYLOAD + 1 : Number(big);
        offset = 10;
      }
      if (!masked) return close(1002); // clients must mask
      if (len > MAX_PAYLOAD) return close(1009);
      if (buf.length < offset + 4 + len) return;
      const mask = buf.subarray(offset, offset + 4);
      const payload = Buffer.from(buf.subarray(offset + 4, offset + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buf = buf.subarray(offset + 4 + len);

      if (opcode === OP_CLOSE) {
        return close(payload.length >= 2 ? payload.readUInt16BE(0) : 1000);
      } else if (opcode === OP_PING) {
        write(frame(OP_PONG, payload));
      } else if (opcode === OP_PONG || opcode === OP_BINARY) {
        // ignored
      } else if (opcode === OP_TEXT && fin) {
        emit("message", { data: payload.toString("utf-8") });
      } else if (opcode === OP_TEXT || opcode === OP_CONTINUATION) {
        return close(1003); // fragmented messages: not needed for doorbells
      } else {
        return close(1002);
      }
    }
  };

  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
  );
  socket.on("data", (chunk: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    parse();
  });
  socket.on("error", (e) => {
    emit("error", e);
    socket.destroy();
  });
  socket.on("close", () => {
    closed = true;
    emit("close", {});
  });
  // Frames that arrived with the upgrade request; parsed after the caller has added its listeners.
  if (buf.length) queueMicrotask(parse);

  return {
    send(data: string) {
      if (closed) throw new Error("WebSocket is closed");
      write(frame(OP_TEXT, Buffer.from(data, "utf-8")));
    },
    addEventListener(type, listener) {
      listeners[type].push(listener);
    },
    close,
  };
}
