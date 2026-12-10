/**
 * Browser-local widget state (opt-in `localState` on the npx server): the view keeps a snapshot of
 * its widget's state in `localStorage` under the instance id, and reads it back when the host
 * replays the widget tool's original result (e.g. after the chat page is reloaded).
 *
 * Nothing leaves the browser, so no server-side scope is needed. Whether the snapshot survives a
 * reload depends on the host: `localStorage` belongs to the view's sandbox origin, which the MCP
 * Apps spec leaves to the host ("typically per-conversation"). Every access is guarded: sandboxed
 * iframes may have no storage at all, and then this is a silent no-op.
 *
 * The model changes a stored instance with `anymcpapp_set_state`, whose result is shown in a view
 * of its own: that view merges the patch into the instance's snapshot and records it under a
 * per-call patch key. Writing that key fires a `storage` event in every other document of the
 * same origin, so the instance's view, if displayed, applies the patch at once; otherwise the
 * instance starts from the patched snapshot the next time it is displayed.
 */
import { putBuffers, removeBuffers } from "./buffers.ts";

const PREFIX = "anymcpapp:state:";
const PATCH_PREFIX = "anymcpapp:patch:";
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

interface PatchRecord {
  v: number;
  t: number;
  widget: string;
  instance: string;
  state: Record<string, unknown>;
}

export type LocalPatchOutcome = "applied" | "already_applied" | "unavailable";

/**
 * Apply the model's patch `patchId` to a stored instance: merge it into the instance's snapshot
 * (creating one holding just the patch if the view never saved one: views start from their tool
 * result's state plus the snapshot) and record it, which notifies the instance's displayed view.
 * A patch already recorded (a replayed `anymcpapp_set_state` result) is not applied again.
 */
export function sendLocalPatch(
  widget: string,
  instance: string,
  patchId: string,
  patch: Record<string, unknown>,
  now = Date.now(),
): LocalPatchOutcome {
  const store = storage();
  if (!store) return "unavailable";
  try {
    const key = `${PATCH_PREFIX}${patchId}`;
    if (store.getItem(key) !== null) return "already_applied";
    saveLocalState(widget, instance, { ...(loadLocalState(widget, instance) ?? {}), ...patch }, now);
    const record: PatchRecord = { v: FORMAT, t: now, widget, instance, state: patch };
    store.setItem(key, JSON.stringify(record));
    return "applied";
  } catch (e) {
    console.warn("[anymcpapp] could not save the widget state change to localStorage", e);
    return "unavailable";
  }
}

/**
 * Call `onPatch` with each patch another document of this origin records for the instance (see
 * `sendLocalPatch`). Returns a function that stops listening.
 */
export function watchLocalPatches(widget: string, instance: string, onPatch: (patch: Record<string, unknown>) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (e: StorageEvent) => {
    if (!e.key?.startsWith(PATCH_PREFIX) || !e.newValue) return;
    try {
      const rec = JSON.parse(e.newValue) as PatchRecord;
      if (rec?.v !== FORMAT || rec.widget !== widget || rec.instance !== instance) return;
      if (rec.state && typeof rec.state === "object") onPatch(rec.state);
    } catch {}
  };
  window.addEventListener("storage", listener);
  return () => window.removeEventListener("storage", listener);
}

/** Delete this runtime's snapshots and patch records older than `maxAgeMs` (and unreadable ones). */
export function pruneLocalState(maxAgeMs = LOCAL_STATE_MAX_AGE_MS, now = Date.now()): void {
  const store = storage();
  if (!store) return;
  try {
    const stale: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const key = store.key(i);
      if (!key?.startsWith(PREFIX) && !key?.startsWith(PATCH_PREFIX)) continue;
      let t = 0;
      try {
        t = (JSON.parse(store.getItem(key) ?? "") as Snapshot).t ?? 0;
      } catch {}
      if (!(now - t < maxAgeMs)) stale.push(key);
    }
    for (const key of stale) store.removeItem(key);
  } catch {}
}
