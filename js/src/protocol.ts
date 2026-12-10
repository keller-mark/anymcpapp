/**
 * Wire protocol between the anymcpapp view runtime and an anymcpapp MCP server.
 * Mirrored in python/src/anymcpapp/_protocol.py. Bump PROTOCOL_VERSION on breaking changes.
 *
 * The comm messages deliberately reuse the Jupyter widget comm message shapes
 * ({method: "update", state, buffer_paths} / {method: "custom", content}) so the server
 * can feed them to a real ipywidgets/anywidget instance unchanged.
 */

export const PROTOCOL_VERSION = 1;

/** Key under which a widget tool result's `structuredContent` carries the payload. */
export const RESULT_KEY = "anymcpapp";

/** App-only tool the runtime calls to deliver comm messages to the server. */
export const COMM_TOOL = "anymcpapp_comm";

/**
 * App-only tool the runtime calls for `experimental.invoke(name, ...)` when `name` is one of the
 * payload's `commands`: a command the npx server runs itself (JS, e.g. the fetch proxy), with no
 * widget instance or state involved. Python-server commands go over COMM_TOOL instead.
 */
export const INVOKE_TOOL = "anymcpapp_invoke";

/** Where to load a widget's ESM or CSS from. */
export type Source = { url: string } | { text: string };

/** Binary parts of a state object, Jupyter-style: paths into the state + base64 payloads. */
export interface EncodedBuffers {
  buffer_paths: (string | number)[][];
  buffers: string[]; // base64
}

/** `structuredContent[RESULT_KEY]` of a widget tool result. */
export interface WidgetPayload extends EncodedBuffers {
  version: number;
  widget: string;
  instance: string;
  esm: Source;
  css?: Source | null;
  state: Record<string, unknown>;
  /** Mirror widget state into the model's context via ui/update-model-context. */
  model_context?: boolean;
  /**
   * Whether a server-side widget instance backs this view (the Python server). `false` (frontend-only,
   * the default for the stateless npx server): state lives in the view, `save_changes()` only updates
   * the model context, and `model.send()` / `experimental.invoke()` are unavailable.
   * Omitted is treated as `true` for compatibility with protocol-1 Python servers.
   */
  backend?: boolean;
  /**
   * Whether the backend runs the widget's Python code (validators, observers, commands). The npx
   * server's backend only stores state (`false`): `model.send()` reaches it but nothing answers,
   * and `experimental.invoke()` is unavailable. Omitted: same as `backend`.
   */
  python?: boolean;
  /**
   * JSON Schema (type "object") of the state the model may read and set: the view uses it for its
   * app-provided `<widget>_get_state` / `<widget>_set_state` tools. Omitted: any keys.
   */
  state_schema?: Record<string, unknown>;
  /**
   * Backend only: poll the server for changes made outside the view (the model calling
   * `anymcpapp_set_state`) at this interval while the view is visible, backing off when idle.
   * Omitted or 0: no polling.
   */
  sync_interval_ms?: number;
  /**
   * Backend only (npx server with a push hub): a `ws(s)://` URL to hold open while displayed. The
   * server sends `"sync"` on it when the model changed the widget; the view then syncs as it
   * would on a poll. While the socket is open the view does not poll; if it fails or closes, the
   * view polls (`sync_interval_ms`) while it reconnects. The view sends `"ping"` every 30 s.
   */
  push_url?: string;
  /**
   * Frontend-only (`backend: false`) npx server with opt-in `localState`: the view keeps its
   * widget's state in the browser's `localStorage` under `instance`, and on a later display of the
   * same instance (the host replaying this result, e.g. after a page reload) starts from it. While
   * displayed, it also applies patches the model sends with `anymcpapp_set_state` (see
   * `LocalPatchPayload`). Ignored when `backend` is true: server-side state and local state are mutually exclusive.
   */
  local_state?: boolean;
  /**
   * Server commands (npx server, opt-in `commands`): names that `experimental.invoke` sends to
   * INVOKE_TOOL instead of to a Python backend. Works with or without `backend`.
   */
  commands?: string[];
}

/**
 * Key under which an npx `localState` server's `anymcpapp_set_state` result carries a
 * `LocalPatchPayload`. The view that receives it does not render a widget: it writes the patch to
 * the browser's `localStorage`, from where the target instance's view (if it is displayed in the
 * same sandbox origin) applies it, and any later display of that instance starts from it.
 */
export const LOCAL_PATCH_KEY = "anymcpapp_local_patch";

/** `structuredContent[LOCAL_PATCH_KEY]` of a local-state `anymcpapp_set_state` result. */
export interface LocalPatchPayload {
  version: number;
  widget: string;
  instance: string;
  /** Unique per tool call: a replayed result (e.g. after a page reload) is not applied again. */
  patch_id: string;
  /** The keys to change (JSON values from the model). */
  state: Record<string, unknown>;
}

export type CommData =
  | { method: "update"; state: Record<string, unknown>; buffer_paths?: (string | number)[][] }
  | { method: "echo_update"; state: Record<string, unknown>; buffer_paths?: (string | number)[][] }
  | { method: "custom"; content: unknown }
  /**
   * Ask the backend for state changes made outside the view. `full`: also return the instance's
   * complete current state, as one `update`. A view sends it once when it mounts, because the
   * host may be replaying the widget tool's original result (e.g. after the chat page was
   * reloaded), whose `state` predates every change since. Servers that predate `full` ignore it.
   */
  | { method: "sync"; full?: boolean };

export interface CommMessage {
  data: CommData;
  buffers: string[]; // base64
}

/** Arguments of COMM_TOOL. */
export interface CommToolArgs {
  instance: string;
  message: CommMessage;
  /** Sent when retrying after the server lost the instance (restart, other replica). */
  restore?: { widget: string; state: Record<string, unknown> } & EncodedBuffers;
}

/** `structuredContent` of a COMM_TOOL result: messages the widget sent back. */
export interface CommToolResult {
  messages: CommMessage[];
  /** Set when the server did not know the instance and no restore was given. */
  unknown_instance?: boolean;
}

/** Arguments of INVOKE_TOOL. */
export interface InvokeToolArgs {
  widget: string;
  instance?: string;
  name: string;
  msg?: unknown;
  buffers?: string[]; // base64
}

/** `structuredContent` of an INVOKE_TOOL result: the command's response and binary parts. */
export interface InvokeToolResult {
  response: unknown;
  buffers: string[]; // base64
}
