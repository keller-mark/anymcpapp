/**
 * An implementation of anywidget's AnyModel backed by an anymcpapp server instead of a
 * Jupyter kernel. Event semantics follow Backbone (which the Jupyter AnyModel wraps):
 *   "change:<key>" -> cb(model, value), "change" -> cb(model), "msg:custom" -> cb(content, buffers)
 */
import type { AnyModel } from "@anywidget/types";
import { base64ToDataView, bytesToBase64, putBuffers, removeBuffers } from "./buffers.ts";
import type { CommData, CommMessage } from "./protocol.ts";

type Callback = (...args: any[]) => void;
type State = Record<string, unknown>;

export interface ModelTransport {
  /** Deliver a comm message to the backend; resolves with the messages the backend sent back. */
  send(data: CommData, buffers: string[]): Promise<CommMessage[]>;
}

export interface McpModelOptions {
  /** Called after local or remote state changes settle (used to mirror state into model context). */
  onStateChange?: (state: State) => void;
  /** Called when a backend round trip fails. Defaults to console.error. */
  onError?: (error: unknown) => void;
}

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b) || a instanceof ArrayBuffer || b instanceof ArrayBuffer) return false;
  if (a && b && typeof a === "object" && typeof b === "object") {
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return false;
    }
  }
  return false;
}

export class McpModel<T extends State = State> implements AnyModel<T> {
  #state: State;
  #dirty = new Set<string>();
  #listeners = new Map<string, Set<Callback>>();
  #transport: ModelTransport | null;
  #queue: Promise<unknown> = Promise.resolve();
  #options: McpModelOptions;

  /**
   * @param state initial state (binary values already decoded)
   * @param transport backend connection; `null` for a static, frontend-only model
   */
  constructor(state: State, transport: ModelTransport | null, options: McpModelOptions = {}) {
    this.#state = { ...state };
    this.#transport = transport;
    this.#options = options;
  }

  get<K extends keyof T>(key: K): T[K] {
    return this.#state[key as string] as T[K];
  }

  set<K extends keyof T>(key: K, value: T[K]): void {
    const k = key as string;
    if (equal(this.#state[k], value)) return;
    this.#state[k] = value;
    this.#dirty.add(k);
    this.#emit(`change:${k}`, this, value);
    this.#emit("change", this);
  }

  /**
   * Set several keys at once, like a Jupyter front end applying one update message: all values
   * are assigned before any `change:*` event fires, so listeners see a consistent state.
   * Marks the keys dirty (call `save_changes()` to send them).
   */
  setMany(patch: State): void {
    const changed = Object.keys(patch).filter((k) => !equal(this.#state[k], patch[k]));
    for (const k of changed) {
      this.#state[k] = patch[k];
      this.#dirty.add(k);
    }
    for (const k of changed) this.#emit(`change:${k}`, this, patch[k]);
    if (changed.length) this.#emit("change", this);
  }

  on(eventName: string, callback: Callback): void {
    for (const name of eventName.split(/\s+/).filter(Boolean)) {
      let set = this.#listeners.get(name);
      if (!set) this.#listeners.set(name, (set = new Set()));
      set.add(callback);
    }
  }

  off(eventName?: string | null, callback?: Callback | null): void {
    const names = eventName ? eventName.split(/\s+/).filter(Boolean) : [...this.#listeners.keys()];
    for (const name of names) {
      if (callback) this.#listeners.get(name)?.delete(callback);
      else this.#listeners.delete(name);
    }
  }

  save_changes(): void {
    if (this.#dirty.size === 0) return;
    const patch: State = {};
    for (const k of this.#dirty) patch[k] = this.#state[k];
    this.#dirty.clear();
    this.#options.onStateChange?.(this.snapshot());
    if (!this.#transport) return;
    const { state, buffer_paths, buffers } = removeBuffers(patch);
    this.#enqueue({ method: "update", state, buffer_paths }, buffers);
  }

  send(content: unknown, _callbacks?: unknown, buffers?: ArrayBuffer[] | ArrayBufferView[]): void {
    if (!this.#transport) {
      console.warn("[anymcpapp] model.send() ignored: no backend connected");
      return;
    }
    const encoded = (buffers ?? []).map((b) =>
      bytesToBase64(b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength)),
    );
    this.#enqueue({ method: "custom", content }, encoded);
  }

  widget_manager = {
    get_model: async (): Promise<never> => {
      throw new Error("[anymcpapp] widget_manager.get_model is not supported");
    },
  };

  /** Current state (shallow copy). */
  snapshot(): State {
    return { ...this.#state };
  }

  /** Wait for all in-flight backend round trips. */
  flush(): Promise<void> {
    return this.#queue.then(() => undefined);
  }

  /**
   * Fetch changes the backend made on its own (e.g. the model set state server-side).
   * `full`: fetch the backend's complete current state instead (see `CommData`).
   * Resolves to whether any state changed. No-op without a backend.
   */
  sync({ full = false }: { full?: boolean } = {}): Promise<boolean> {
    const transport = this.#transport;
    if (!transport) return Promise.resolve(false);
    let changed = false;
    this.#queue = this.#queue
      .then(() => transport.send(full ? { method: "sync", full: true } : { method: "sync" }, []))
      .then((messages) => {
        const before = JSON.stringify(this.#state);
        this.receive(messages);
        changed = messages.length > 0 && JSON.stringify(this.#state) !== before;
      })
      .catch((e) => (this.#options.onError ?? ((err) => console.error("[anymcpapp]", err)))(e));
    return this.#queue.then(() => changed);
  }

  /** Apply messages sent by the backend (state updates and custom messages). */
  receive(messages: CommMessage[]): void {
    let changed = false;
    for (const { data, buffers } of messages) {
      if (data.method === "update") {
        const state = { ...data.state };
        putBuffers(state, data.buffer_paths, buffers);
        changed = this.applyRemote(state) || changed;
      } else if (data.method === "custom") {
        this.#emit("msg:custom", data.content, buffers.map(base64ToDataView));
      }
      // "echo_update" (ipywidgets >= 8) only confirms values we already hold: ignore.
    }
    if (changed) this.#options.onStateChange?.(this.snapshot());
  }

  /** Set values that came from the backend: emits change events but does not mark keys dirty. */
  applyRemote(state: State): boolean {
    const changedKeys = Object.keys(state).filter((k) => !equal(this.#state[k], state[k]));
    for (const k of changedKeys) {
      this.#state[k] = state[k];
      this.#dirty.delete(k);
    }
    for (const k of changedKeys) this.#emit(`change:${k}`, this, state[k]);
    if (changedKeys.length) this.#emit("change", this);
    return changedKeys.length > 0;
  }

  #enqueue(data: CommData, buffers: string[]): void {
    const transport = this.#transport!;
    this.#queue = this.#queue
      .then(() => transport.send(data, buffers))
      .then((messages) => this.receive(messages))
      .catch((e) => (this.#options.onError ?? ((err) => console.error("[anymcpapp]", err)))(e));
  }

  #emit(name: string, ...args: unknown[]): void {
    for (const cb of [...(this.#listeners.get(name) ?? [])]) {
      try {
        cb(...args);
      } catch (e) {
        console.error(`[anymcpapp] error in "${name}" listener`, e);
      }
    }
  }
}
