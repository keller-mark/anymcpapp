/**
 * Jupyter-widgets-style binary handling: binary values (ArrayBuffer, typed arrays, DataView)
 * are pulled out of a state object into a list of buffers + the paths where they lived, and
 * base64-encoded for JSON transport. Mirrors ipywidgets' _remove_buffers / _put_buffers.
 */
import type { EncodedBuffers } from "./protocol.ts";

type Path = (string | number)[];

function isBinary(v: unknown): v is ArrayBuffer | ArrayBufferView {
  return v instanceof ArrayBuffer || ArrayBuffer.isView(v);
}

function toBytes(v: ArrayBuffer | ArrayBufferView): Uint8Array {
  return v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

export function base64ToDataView(b64: string): DataView {
  const s = atob(b64);
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return new DataView(bytes.buffer);
}

/**
 * Returns a copy of `state` with binary values removed (deleted from objects, set to null in
 * arrays, as @jupyter-widgets/base does), plus their paths and base64 payloads.
 */
export function removeBuffers<T>(state: T): { state: T } & EncodedBuffers {
  const buffer_paths: Path[] = [];
  const buffers: string[] = [];

  function walk(value: unknown, path: Path): unknown {
    if (isBinary(value)) {
      buffer_paths.push(path);
      buffers.push(bytesToBase64(toBytes(value)));
      return undefined;
    }
    if (Array.isArray(value)) {
      return value.map((v, i) => {
        const out = walk(v, [...path, i]);
        return out === undefined && isBinary(v) ? null : out;
      });
    }
    if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const w = walk(v, [...path, k]);
        if (!(w === undefined && isBinary(v))) out[k] = w;
      }
      return out;
    }
    return value;
  }

  return { state: walk(state, []) as T, buffer_paths, buffers };
}

/** Inverse of removeBuffers: decodes base64 buffers to DataViews and puts them at their paths (mutates). */
export function putBuffers(state: Record<string, unknown>, buffer_paths: Path[] = [], buffers: string[] = []): void {
  buffer_paths.forEach((path, i) => {
    let obj: any = state;
    for (const key of path.slice(0, -1)) {
      if (obj[key] === undefined || obj[key] === null) obj[key] = {};
      obj = obj[key];
    }
    obj[path[path.length - 1]] = base64ToDataView(buffers[i]);
  });
}
