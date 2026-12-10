import { describe, expect, it } from "vitest";
import { resultText, stateKeyLines, toolDescriptionSuffix, validatePatch } from "../src/describe.ts";

const schema = {
  type: "object",
  properties: {
    count: { type: "integer", default: 0, description: "Starting count" },
    tags: { type: "array", items: { type: "string" } },
    size: { anyOf: [{ type: "number" }, { type: "null" }] },
  },
  additionalProperties: false,
};

describe("describe", () => {
  it("lists state keys with types, defaults and descriptions", () => {
    expect(stateKeyLines(schema)).toEqual([
      "- count (integer, default 0): Starting count",
      "- tags (array of string)",
      "- size (number or null)",
    ]);
    expect(stateKeyLines({ type: "object", properties: {} })).toBeNull();
  });

  it("tells the model how to get/set state, per backend", () => {
    const front = toolDescriptionSuffix({ widget: "counter", schema, backend: false, modelContext: true });
    expect(front).toContain("- count (integer, default 0): Starting count");
    expect(front).toContain("reported to you automatically");
    expect(front).toContain("`counter_get_state` and `counter_set_state`");
    expect(front).toContain("call `counter` again with the complete desired state");
    const py = toolDescriptionSuffix({ widget: "counter", schema, backend: true, modelContext: false });
    expect(py).toContain("`anymcpapp_get_state`");
    expect(py).toContain("`anymcpapp_set_state`");
    expect(py).not.toContain("reported to you automatically");
    expect(py).toContain("Python validators");
    const store = toolDescriptionSuffix({ widget: "counter", schema, backend: true, python: false, modelContext: true });
    expect(store).toContain("`anymcpapp_set_state`");
    expect(store).toContain("The displayed widget updates within a few seconds.");
    expect(store).not.toContain("Python");
    const local = toolDescriptionSuffix({ widget: "counter", schema, backend: false, modelContext: true, localState: true });
    expect(local).toContain('call `anymcpapp_set_state` with `widget` "counter"');
    expect(local).not.toContain("call `counter` again");
    expect(local).not.toContain("anymcpapp_get_state");
    expect(resultText("counter", "i1", "{}", false, true)).toContain('`anymcpapp_set_state`, passing widget "counter", instance "i1"');
    expect(toolDescriptionSuffix({ widget: "w", backend: false, modelContext: true })).toContain("any JSON object");
    expect(resultText("counter", "i1", '{"count":1}', false)).toBe(
      'Displayed the "counter" widget to the user (instance "i1"). Current state: {"count":1}. ' +
        "To change its state, use `counter_set_state` if your client lists it; otherwise call `counter` again with the full state.",
    );
  });

  it("validates patches", () => {
    expect(validatePatch({ count: 3, tags: ["a"], size: null }, schema)).toEqual([]);
    expect(validatePatch({ count: "3" }, schema)).toEqual(['"count" must be integer']);
    expect(validatePatch({ extra: 1 }, { type: "object", properties: {} })).toEqual([]);
  });
});
