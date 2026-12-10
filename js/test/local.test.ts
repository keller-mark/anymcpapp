import { afterEach, describe, expect, it, vi } from "vitest";
import { AnyMcpAppRuntime, type AppLike } from "../src/app.ts";
import { LOCAL_STATE_MAX_AGE_MS, loadLocalState, pruneLocalState, saveLocalState } from "../src/local.ts";
import { LOCAL_PATCH_KEY, PROTOCOL_VERSION, RESULT_KEY, type LocalPatchPayload, type WidgetPayload } from "../src/protocol.ts";

const counterModule = {
  default: {
    render({ model, el }: any) {
      const btn = document.createElement("button");
      const label = () => `count is ${model.get("count")}`;
      btn.textContent = label();
      btn.addEventListener("click", () => {
        model.set("count", model.get("count") + 1);
        model.save_changes();
      });
      model.on("change:count", () => (btn.textContent = label()));
      el.appendChild(btn);
    },
  },
};

const payload = (overrides: Partial<WidgetPayload> = {}): WidgetPayload => ({
  version: PROTOCOL_VERSION,
  widget: "counter",
  instance: "i1",
  esm: { text: "" },
  css: null,
  state: { count: 1 },
  buffer_paths: [],
  buffers: [],
  backend: false,
  local_state: true,
  ...overrides,
});

const shown: AppLike[] = [];

/** A fresh view (a fresh iframe after a reload) that receives `p`. */
async function show(p: WidgetPayload | { [LOCAL_PATCH_KEY]: LocalPatchPayload }) {
  const app: AppLike & { contexts: any[] } = {
    ontoolresult: undefined,
    onhostcontextchanged: undefined,
    onteardown: undefined,
    contexts: [],
    connect: vi.fn(async () => {}),
    callServerTool: vi.fn(async () => ({ structuredContent: { messages: [] } })),
    updateModelContext: vi.fn(async (c) => void app.contexts.push(c)),
    getHostContext: () => ({}),
    getHostCapabilities: () => ({ updateModelContext: { text: {} } }),
  };
  const root = document.createElement("div");
  const runtime = new AnyMcpAppRuntime({ root, app, modelContextDebounceMs: 0, loadModule: async () => ({ module: counterModule, method: "blob" }) });
  await runtime.start();
  shown.push(app);
  app.ontoolresult!({ structuredContent: LOCAL_PATCH_KEY in p ? p : { [RESULT_KEY]: p } });
  await runtime.whenIdle();
  return { app, root, runtime, button: () => root.querySelector("button")! };
}

afterEach(async () => {
  for (const app of shown.splice(0)) await app.onteardown!(); // the iframes go away
  localStorage.clear();
});

describe("local state (browser localStorage)", () => {
  it("survives a reload: a replayed tool result renders with the user's changes", async () => {
    const first = await show(payload());
    first.button().click();
    first.button().click();
    expect(first.button().textContent).toBe("count is 3");

    const reloaded = await show(payload()); // the host replays the original result (count 1)
    expect(reloaded.button().textContent).toBe("count is 3");
    await new Promise((r) => setTimeout(r, 5));
    // The model only saw the original state: tell it the restored one.
    expect(reloaded.app.contexts.at(-1).structuredContent).toMatchObject({ instance: "i1", state: { count: 3 } });
    expect(reloaded.app.callServerTool).not.toHaveBeenCalled(); // nothing goes to the server
  });

  it("keeps instances apart, and is off unless the payload asks for it", async () => {
    (await show(payload())).button().click();
    expect((await show(payload({ instance: "i2" }))).button().textContent).toBe("count is 1");
    expect((await show(payload({ local_state: false }))).button().textContent).toBe("count is 1");
    localStorage.clear();
    (await show(payload({ local_state: undefined }))).button().click();
    expect(localStorage.length).toBe(0);
  });

  it("is ignored for backend widgets (server-side state wins)", async () => {
    saveLocalState("counter", "i1", { count: 50 });
    const view = await show(payload({ backend: true, python: false, sync_interval_ms: 0 }));
    expect(view.button().textContent).toBe("count is 1");
    await view.app.onteardown!();
  });

  it("re-delivery of the same instance keeps the view's (newer) state", async () => {
    const view = await show(payload());
    view.button().click();
    view.app.ontoolresult!({ structuredContent: { [RESULT_KEY]: payload() } });
    await view.runtime.whenIdle();
    expect(view.button().textContent).toBe("count is 2");
  });

  it("round-trips binary values and expires old snapshots", () => {
    saveLocalState("w", "a", { n: 1, blob: new Uint8Array([1, 2, 3]) }, 1000);
    const got = loadLocalState("w", "a")!;
    expect(got.n).toBe(1);
    expect([...new Uint8Array((got.blob as DataView).buffer)]).toEqual([1, 2, 3]);
    expect(loadLocalState("other-widget", "a")).toBeUndefined();

    saveLocalState("w", "b", { n: 2 }, 1000 + LOCAL_STATE_MAX_AGE_MS);
    localStorage.setItem("anymcpapp:state:w:broken", "{not json");
    localStorage.setItem("unrelated", "keep");
    pruneLocalState(LOCAL_STATE_MAX_AGE_MS, 1001 + LOCAL_STATE_MAX_AGE_MS);
    expect(loadLocalState("w", "a")).toBeUndefined(); // too old
    expect(loadLocalState("w", "b")).toEqual({ n: 2 });
    expect(localStorage.getItem("anymcpapp:state:w:broken")).toBeNull();
    expect(localStorage.getItem("unrelated")).toBe("keep");
  });

  const patchResult = (state: Record<string, unknown>, patch_id = "p1") => ({
    [LOCAL_PATCH_KEY]: { version: PROTOCOL_VERSION, widget: "counter", instance: "i1", patch_id, state },
  });

  /**
   * A browser fires a `storage` event in every other same-origin document (here: the other views)
   * when one writes localStorage. happy-dom has one window: fire them for the patch records.
   */
  function notifyOtherViews() {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)!;
      if (key.startsWith("anymcpapp:patch:")) window.dispatchEvent(new StorageEvent("storage", { key, newValue: localStorage.getItem(key) }));
    }
  }

  it("the model's set_state patch reaches the displayed view through localStorage", async () => {
    const view = await show(payload());
    const patchView = await show(patchResult({ count: 42 }));
    notifyOtherViews();
    expect(patchView.root.textContent).toContain("Changed count in the counter widget");
    expect(patchView.root.querySelector(".anymcpapp-patch")!.getAttribute("data-outcome")).toBe("applied");
    expect(view.button().textContent).toBe("count is 42"); // applied live
    await new Promise((r) => setTimeout(r, 5));
    expect(view.app.contexts.at(-1).structuredContent).toMatchObject({ instance: "i1", state: { count: 42 } });

    // The user keeps going; a reload replays both results: the patch is not applied twice.
    view.button().click();
    const replayedPatch = await show(patchResult({ count: 42 }));
    expect(replayedPatch.root.querySelector(".anymcpapp-patch")!.getAttribute("data-outcome")).toBe("already_applied");
    expect((await show(payload())).button().textContent).toBe("count is 43");
  });

  it("a patch for an instance that is not displayed applies when it is shown", async () => {
    await show(patchResult({ count: 9 }, "p2"));
    expect((await show(payload())).button().textContent).toBe("count is 9");
    expect((await show(payload({ instance: "i2" }))).button().textContent).toBe("count is 1");
  });

  it("is a silent no-op when storage is unavailable or full", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    const view = await show(payload());
    view.button().click();
    expect(view.button().textContent).toBe("count is 2"); // the widget keeps working
    set.mockRestore();
    warn.mockRestore();
  });
});
