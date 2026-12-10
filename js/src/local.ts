/**
 * Browser-local widget state (opt-in `localState` on the npx server): the view keeps a snapshot of
 * its widget's state in `localStorage` under the instance id, and reads it back when the host
 * replays the widget tool's original result (e.g. after the chat page is reloaded).
 *
 * Nothing leaves the browser, so no server-side scope is needed. Whether the snapshot survives a
 * reload depends on the host: `localStorage` belongs to the view's sandbox origin, which the MCP
 * Apps spec leaves to the host ("typically per-conversation"). Every access is guarded: sandboxed
 * iframes may have no storage at all, and then this is a silent no-op.
 */
import { putBuffers, removeBuffers } from "./buffers.ts";

const PREFIX = "anymcpapp:state:";
const FORMAT = 1;
/** Snapshots not written for this long are deleted when a view starts. */
export const LOCAL_STATE_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

interface Snapshot {
  v: number;
  /** Last write (ms since epoch), for expiry. */
  t: number;
  widget: string;
  state: Record<string, unknown>;
  buffer_paths: (string | number)[][];
  buffers: string[];
}

/** `localStorage`, or null where reading it throws (opaque-origin sandboxes) or it doesn't exist. */
function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

const keyOf = (widget: string, instance: string) => `${PREFIX}${widget}:${instance}`;

/** The saved state of an instance (binary values decoded), or undefined. */
export function loadLocalState(widget: string, instance: string): Record<string, unknown> | undefined {
  const store = storage();
  if (!store) return undefined;
  try {
    const text = store.getItem(keyOf(widget, instance));
    if (!text) return undefined;
    const snap = JSON.parse(text) as Snapshot;
    if (snap?.v !== FORMAT || snap.widget !== widget || !snap.state || typeof snap.state !== "object") return undefined;
    const state = { ...snap.state };
    putBuffers(state, snap.buffer_paths ?? [], snap.buffers ?? []);
    return state;
  } catch {
    return undefined;
  }
}

let warnedWrite = false;

/** Save an instance's state. Failures (quota, no storage) are logged once and otherwise ignored. */
export function saveLocalState(widget: string, instance: string, state: Record<string, unknown>, now = Date.now()): void {
  const store = storage();
  if (!store) return;
  try {
    const { state: plain, buffer_paths, buffers } = removeBuffers(state);
    const snap: Snapshot = { v: FORMAT, t: now, widget, state: plain, buffer_paths, buffers };
    store.setItem(keyOf(widget, instance), JSON.stringify(snap));
  } catch (e) {
    if (!warnedWrite) console.warn("[anymcpapp] could not save widget state to localStorage", e);
    warnedWrite = true;
  }
}

/** Delete this runtime's snapshots older than `maxAgeMs` (and unreadable ones). */
export function pruneLocalState(maxAgeMs = LOCAL_STATE_MAX_AGE_MS, now = Date.now()): void {
  const store = storage();
  if (!store) return;
  try {
    const stale: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (!key?.startsWith(PREFIX)) continue;
      let t = 0;
      try {
        t = (JSON.parse(store.getItem(key) ?? "") as Snapshot).t ?? 0;
      } catch {}
      if (!(now - t < maxAgeMs)) stale.push(key);
    }
    for (const key of stale) store.removeItem(key);
  } catch {}
}
