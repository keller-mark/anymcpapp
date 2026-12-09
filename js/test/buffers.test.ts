import { describe, expect, it } from "vitest";
import { putBuffers, removeBuffers } from "../src/buffers.ts";

describe("removeBuffers / putBuffers", () => {
  it("round-trips binary values nested in objects and arrays", () => {
    const state = {
      a: 1,
      bytes: new Uint8Array([1, 2, 3]),
      nested: { view: new DataView(new Uint8Array([9]).buffer), keep: "x" },
      list: [new Uint8Array([4]).buffer, "y"],
    };
    const { state: plain, buffer_paths, buffers } = removeBuffers(state);

    expect(plain).toEqual({ a: 1, nested: { keep: "x" }, list: [null, "y"] });
    expect(buffer_paths).toEqual([["bytes"], ["nested", "view"], ["list", 0]]);
    expect(buffers).toEqual(["AQID", "CQ==", "BA=="]);

    const restored = structuredClone(plain) as Record<string, any>;
    putBuffers(restored, buffer_paths, buffers);
    expect(new Uint8Array(restored.bytes.buffer)).toEqual(new Uint8Array([1, 2, 3]));
    expect(restored.nested.view.getUint8(0)).toBe(9);
    expect(restored.list[0]).toBeInstanceOf(DataView);
    expect(restored.list[1]).toBe("y");
  });

  it("respects typed-array offsets", () => {
    const backing = new Uint8Array([0, 0, 7, 8, 0]);
    const { buffers } = removeBuffers({ v: backing.subarray(2, 4) });
    expect(buffers).toEqual(["Bwg="]);
  });

  it("leaves non-binary state untouched", () => {
    const state = { a: [1, { b: null }], s: "x" };
    expect(removeBuffers(state)).toEqual({ state, buffer_paths: [], buffers: [] });
  });
});
