import { describe, expect, it, vi } from "vitest";
import { McpModel, type ModelTransport } from "../src/model.ts";
import { createExperimental, MountedWidget, resolveWidget } from "../src/widget.ts";

describe("resolveWidget", () => {
  it("accepts an object or a (async) factory default export", async () => {
    const render = () => {};
    expect((await resolveWidget({ default: { render } })).render).toBe(render);
    expect((await resolveWidget({ default: async () => ({ render }) })).render).toBe(render);
  });

  it("accepts the deprecated named `render` export", async () => {
    const render = () => {};
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await resolveWidget({ render })).render).toBe(render);
  });

  it("rejects modules without a usable widget", async () => {
    await expect(resolveWidget({})).rejects.toThrow(/default export/);
    await expect(resolveWidget({ default: { foo: 1 } })).rejects.toThrow(/render/);
  });
});

describe("MountedWidget", () => {
  it("calls initialize then render, and runs cleanups (render first) on destroy", async () => {
    const calls: string[] = [];
    let signal: AbortSignal | undefined;
    const model = new McpModel({}, null);
    const el = document.createElement("div");
    const mounted = await MountedWidget.mount(
      {
        initialize: () => {
          calls.push("initialize");
          return () => { calls.push("cleanup:initialize"); };
        },
        render: (props) => {
          calls.push("render");
          signal = props.signal;
          expect(props.el).toBe(el);
          expect(props.model).toBe(model);
          return () => { calls.push("cleanup:render"); };
        },
      },
      model,
      el,
    );
    expect(calls).toEqual(["initialize", "render"]);
    await mounted.destroy();
    expect(calls).toEqual(["initialize", "render", "cleanup:render", "cleanup:initialize"]);
    expect(signal?.aborted).toBe(true);
  });
});

describe("experimental.invoke", () => {
  it("speaks anywidget's command protocol over model.send / msg:custom", async () => {
    let model: McpModel;
    const transport: ModelTransport = {
      send: async (data, buffers) => {
        const msg = (data as any).content;
        expect(msg.kind).toBe("anywidget-command");
        expect(buffers).toEqual(["AQ=="]);
        return [
          { data: { method: "custom", content: { id: "other", kind: "anywidget-command-response", response: 0 } }, buffers: [] },
          {
            data: { method: "custom", content: { id: msg.id, kind: "anywidget-command-response", response: msg.msg.x * 2 } },
            buffers: ["Ag=="],
          },
        ];
      },
    };
    model = new McpModel({}, transport);
    const [response, buffers] = await createExperimental(model).invoke<number>("double", { x: 21 }, {
      buffers: [new DataView(new Uint8Array([1]).buffer)],
    });
    expect(response).toBe(42);
    expect(buffers[0].getUint8(0)).toBe(2);
  });

  it("rejects when the signal times out", async () => {
    const model = new McpModel({}, { send: async () => [] });
    await expect(createExperimental(model, 20).invoke("slow")).rejects.toBeDefined();
  });
});

describe("MountedWidget without a backend", () => {
  it("rejects experimental.invoke immediately with a helpful error", async () => {
    let invoke: Promise<unknown> | undefined;
    await MountedWidget.mount(
      { render: ({ experimental }) => { invoke = experimental.invoke("cmd"); } },
      new McpModel({}, null),
      document.createElement("div"),
      { backend: false },
    );
    await expect(invoke).rejects.toThrow(/no backend answers this command/);
  });
});
