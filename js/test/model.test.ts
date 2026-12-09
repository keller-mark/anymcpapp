import { describe, expect, it, vi } from "vitest";
import { McpModel, type ModelTransport } from "../src/model.ts";
import type { CommData, CommMessage } from "../src/protocol.ts";

function fakeTransport(reply: (data: CommData, buffers: string[]) => CommMessage[] = () => []) {
  const sent: { data: CommData; buffers: string[] }[] = [];
  const transport: ModelTransport = {
    send: async (data, buffers) => {
      sent.push({ data, buffers });
      return reply(data, buffers);
    },
  };
  return { transport, sent };
}

describe("McpModel", () => {
  it("get/set emit Backbone-style change events", () => {
    const model = new McpModel({ count: 1 }, null);
    const onKey = vi.fn();
    const onAny = vi.fn();
    model.on("change:count", onKey);
    model.on("change", onAny);

    model.set("count", 2);
    expect(model.get("count")).toBe(2);
    expect(onKey).toHaveBeenCalledWith(model, 2);
    expect(onAny).toHaveBeenCalledWith(model);

    model.set("count", 2); // unchanged value: no event
    expect(onKey).toHaveBeenCalledTimes(1);
  });

  it("off() removes by name, by callback, or everything", () => {
    const model = new McpModel({ a: 0, b: 0 }, null);
    const a = vi.fn();
    const b = vi.fn();
    model.on("change:a change:b", a);
    model.on("change:b", b);
    model.off("change:a", a);
    model.set("a", 1);
    expect(a).not.toHaveBeenCalled();
    model.off(null, b);
    model.set("b", 1);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
    model.off();
    model.set("b", 2);
    expect(a).toHaveBeenCalledTimes(1);
  });

  it("save_changes sends only dirty keys as a Jupyter-style update, with buffers", async () => {
    const { transport, sent } = fakeTransport();
    const model = new McpModel({ count: 1, label: "x", data: null }, transport);
    model.set("count", 5);
    model.set("data", new Uint8Array([1, 2]));
    model.save_changes();
    model.save_changes(); // nothing dirty: no second message
    await model.flush();

    expect(sent).toEqual([
      { data: { method: "update", state: { count: 5 }, buffer_paths: [["data"]] }, buffers: ["AQI="] },
    ]);
  });

  it("applies state updates and custom messages sent back by the backend", async () => {
    const { transport } = fakeTransport((data) =>
      data.method === "custom"
        ? [
            { data: { method: "update", state: { doubled: 10 } }, buffers: [] },
            { data: { method: "echo_update", state: { count: 5 } }, buffers: [] },
            { data: { method: "custom", content: { pong: true } }, buffers: ["AQI="] },
          ]
        : [],
    );
    const onStateChange = vi.fn();
    const model = new McpModel({ count: 5, doubled: 0 }, transport, { onStateChange });
    const onDoubled = vi.fn();
    const onMsg = vi.fn();
    model.on("change:doubled", onDoubled);
    model.on("msg:custom", onMsg);

    model.send({ ping: true });
    await model.flush();

    expect(model.get("doubled")).toBe(10);
    expect(onDoubled).toHaveBeenCalledWith(model, 10);
    expect(onMsg).toHaveBeenCalledTimes(1);
    const [content, buffers] = onMsg.mock.calls[0];
    expect(content).toEqual({ pong: true });
    expect(buffers[0]).toBeInstanceOf(DataView);
    expect(buffers[0].getUint8(1)).toBe(2);
    expect(onStateChange).toHaveBeenCalledWith({ count: 5, doubled: 10 });
  });

  it("keeps round trips in order and reports failures without breaking the queue", async () => {
    const order: string[] = [];
    const onError = vi.fn();
    let fail = true;
    const transport: ModelTransport = {
      send: async (data) => {
        await new Promise((r) => setTimeout(r, fail ? 20 : 1));
        order.push(JSON.stringify(data));
        if (fail) {
          fail = false;
          throw new Error("boom");
        }
        return [];
      },
    };
    const model = new McpModel({ n: 0 }, transport, { onError });
    model.set("n", 1);
    model.save_changes();
    model.set("n", 2);
    model.save_changes();
    await model.flush();
    expect(order).toEqual([
      JSON.stringify({ method: "update", state: { n: 1 }, buffer_paths: [] }),
      JSON.stringify({ method: "update", state: { n: 2 }, buffer_paths: [] }),
    ]);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("remote updates do not mark keys dirty", async () => {
    const { transport, sent } = fakeTransport();
    const model = new McpModel({ x: 1 }, transport);
    model.applyRemote({ x: 2 });
    model.save_changes();
    await model.flush();
    expect(sent).toEqual([]);
  });
});
