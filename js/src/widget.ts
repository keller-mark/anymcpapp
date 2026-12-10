/**
 * AFM lifecycle (same rules as anywidget's front end): resolve the widget definition from a
 * module namespace, call initialize() once per model and render() once per view, and run the
 * returned cleanup functions on teardown.
 */
import type { AnyModel, Experimental, Initialize, Render } from "@anywidget/types";

export interface WidgetDef {
  initialize?: Initialize<any>;
  render?: Render<any>;
}

export async function resolveWidget(mod: Record<string, any>): Promise<WidgetDef> {
  if (typeof mod.render === "function" && !mod.default) {
    console.warn("[anymcpapp] a named `render` export is deprecated in anywidget; use `export default { render }`");
    return { render: mod.render };
  }
  if (!mod.default) throw new Error("[anymcpapp] widget module must have a default export (an object or a function returning one)");
  const def = typeof mod.default === "function" ? await mod.default() : mod.default;
  if (!def || (typeof def.render !== "function" && typeof def.initialize !== "function")) {
    throw new Error("[anymcpapp] widget default export must provide `render` and/or `initialize`");
  }
  return def;
}

/** anywidget's experimental.invoke protocol (msg:custom request/response), see packages/anywidget/src/invoke.ts. */
export function createExperimental(model: AnyModel, defaultTimeoutMs = 30_000): Experimental {
  return {
    invoke<T>(name: string, msg?: unknown, options: { buffers?: DataView[]; signal?: AbortSignal } = {}) {
      const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      const signal = options.signal ?? AbortSignal.timeout(defaultTimeoutMs);
      return new Promise<[T, DataView[]]>((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        const handler = (m: any, buffers: DataView[]) => {
          if (!m || m.id !== id || m.kind !== "anywidget-command-response") return;
          model.off("msg:custom", handler);
          resolve([m.response as T, buffers]);
        };
        signal.addEventListener("abort", () => {
          model.off("msg:custom", handler);
          reject(signal.reason);
        });
        model.on("msg:custom", handler);
        model.send({ id, kind: "anywidget-command", name, msg }, undefined, options.buffers ?? []);
      });
    },
  } as Experimental;
}

/** Commands the server runs itself (npx server `commands`), reached without a Python backend. */
export interface ServerCommands {
  names: ReadonlySet<string>;
  call(name: string, msg: unknown, buffers: DataView[], signal: AbortSignal): Promise<[unknown, DataView[]]>;
}

/** No Python backend (frontend-only, or the npx server's state store): nothing answers commands, so fail fast instead of timing out. */
function noBackendError(name: string): Error {
  return new Error(
    `[anymcpapp] experimental.invoke(${JSON.stringify(name)}): no backend answers this command. Serve the widget ` +
      "with the Python server (uvx anymcpapp ...) to use @anywidget.experimental.command, or give the npx " +
      "server a command of that name (e.g. the fetch proxy: --proxy, or `commands` in createAnyMcpApp).",
  );
}

/**
 * `experimental` for a mounted widget: server commands go to the server (`serverCommands`), other
 * names to the Python backend over msg:custom (`python`), or fail fast.
 */
export function experimentalFor(model: AnyModel, python: boolean, serverCommands?: ServerCommands, defaultTimeoutMs = 30_000): Experimental {
  const viaPython = python ? createExperimental(model, defaultTimeoutMs) : null;
  return {
    invoke<T>(name: string, msg?: unknown, options: { buffers?: DataView[]; signal?: AbortSignal } = {}) {
      if (serverCommands?.names.has(name)) {
        const signal = options.signal ?? AbortSignal.timeout(defaultTimeoutMs);
        if (signal.aborted) return Promise.reject(signal.reason);
        const aborted = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        return Promise.race([serverCommands.call(name, msg, options.buffers ?? [], signal), aborted]) as Promise<[T, DataView[]]>;
      }
      if (viaPython) return viaPython.invoke<T>(name, msg, options);
      return Promise.reject(noBackendError(name));
    },
  } as Experimental;
}

type Cleanup = () => unknown;

/** A widget mounted into an element. `destroy()` runs render + initialize cleanups and aborts the signal. */
export class MountedWidget {
  #cleanups: Cleanup[] = [];
  #controller = new AbortController();

  private constructor() {}

  /**
   * `backend`: a Python backend answers `experimental.invoke` commands. `serverCommands`: names
   * the (npx) server answers itself, whatever `backend` says.
   */
  static async mount(
    def: WidgetDef,
    model: AnyModel,
    el: HTMLElement,
    { backend = true, serverCommands }: { backend?: boolean; serverCommands?: ServerCommands } = {},
  ): Promise<MountedWidget> {
    const mounted = new MountedWidget();
    const signal = mounted.#controller.signal;
    const experimental = experimentalFor(model, backend, serverCommands);
    const host = {
      getWidget: async () => {
        throw new Error("[anymcpapp] host.getWidget is not supported");
      },
      getModel: async () => {
        throw new Error("[anymcpapp] host.getModel is not supported");
      },
    };
    const init = await def.initialize?.({ model, signal, experimental } as any);
    if (typeof init === "function") mounted.#cleanups.push(init as Cleanup);
    const cleanup = await def.render?.({ model, el, signal, experimental, host } as any);
    if (typeof cleanup === "function") mounted.#cleanups.unshift(cleanup); // render cleanup runs first
    return mounted;
  }

  async destroy(): Promise<void> {
    this.#controller.abort();
    for (const fn of this.#cleanups.splice(0)) {
      try {
        await fn();
      } catch (e) {
        console.error("[anymcpapp] widget cleanup failed", e);
      }
    }
  }
}
