/**
 * Everything the model is told about a widget's state: which keys exist (from the state schema),
 * and how to read and change them after the widget is displayed. Shared by the npx server (tool
 * descriptions and results) and the view runtime (app-provided tools). Mirrored in
 * python/src/anymcpapp/_describe.py.
 *
 * How the model can get/set state depends on the backend and the host:
 *   - every host: tool arguments set the initial state; with model context on, the user's changes
 *     are pushed to the model (ui/update-model-context)
 *   - hosts that support app-provided tools (MCP Apps draft): `<widget>_get_state` /
 *     `<widget>_set_state`, served by the displayed view itself
 *   - Python server: `anymcpapp_get_state` / `anymcpapp_set_state` server tools (the view syncs)
 *   - npx server with a state store: the same server tools, without Python code running
 *   - npx server with local state: `anymcpapp_set_state` (with the widget name), whose result view
 *     hands the change to the displayed widget through the browser's localStorage
 *   - frontend-only without app tools: call the widget tool again with the full state
 */

export type JsonSchema = Record<string, unknown>;

export const GET_STATE_TOOL = "anymcpapp_get_state";
export const SET_STATE_TOOL = "anymcpapp_set_state";

export function appToolNames(widget: string): { get: string; set: string } {
  return { get: `${widget}_get_state`, set: `${widget}_set_state` };
}

function typeLabel(s: Record<string, unknown>): string {
  if (Array.isArray(s.enum)) return `one of ${s.enum.map((v) => JSON.stringify(v)).join(", ")}`;
  if ("const" in s) return `always ${JSON.stringify(s.const)}`;
  const alt = (s.anyOf ?? s.oneOf) as Record<string, unknown>[] | undefined;
  if (Array.isArray(alt)) return alt.map(typeLabel).join(" or ");
  if (Array.isArray(s.type)) return s.type.join(" or ");
  if (typeof s.type === "string") {
    if (s.type === "array" && s.items && typeof s.items === "object") return `array of ${typeLabel(s.items as Record<string, unknown>)}`;
    return s.type;
  }
  return "any";
}

/** `- count (integer, default 0): Starting count` per property; null if the schema names no keys. */
export function stateKeyLines(schema: JsonSchema | undefined): string[] | null {
  const props = (schema?.properties ?? {}) as Record<string, Record<string, unknown>>;
  const keys = Object.keys(props);
  if (!keys.length) return null;
  return keys.map((k) => {
    const p = props[k] ?? {};
    const parts = [typeLabel(p)];
    if ("default" in p) parts.push(`default ${JSON.stringify(p.default)}`);
    const desc = typeof p.description === "string" && p.description ? `: ${p.description}` : "";
    return `- ${k} (${parts.join(", ")})${desc}`;
  });
}

function stateSection(schema: JsonSchema | undefined): string {
  const lines = stateKeyLines(schema);
  return lines
    ? `Widget state (the keys you can set and read):\n${lines.join("\n")}`
    : "Widget state: any JSON object; the widget defines which keys it uses.";
}

export interface DescribeOptions {
  widget: string;
  schema?: JsonSchema;
  /** A server-side instance backs the view. */
  backend: boolean;
  /** The backend runs the widget's Python code (validators, observers). Default: `backend`. */
  python?: boolean;
  /** The user's changes are mirrored into the model's context. */
  modelContext: boolean;
  /** Frontend-only with browser-local state (npx `localState`): `SET_STATE_TOOL` takes the widget name. */
  localState?: boolean;
}

/** How to change a frontend-only widget with browser-local state. */
function localSetStateHow(widget: string, instance: string): string {
  return (
    `change it with \`${SET_STATE_TOOL}\`, passing widget "${widget}", instance "${instance}", and only the keys ` +
    "to change; the change is applied in the user's browser to the displayed widget (and kept for when it is shown again)"
  );
}

/** Appended to the widget tool's description. */
export function toolDescriptionSuffix({ widget, schema, backend, python = backend, modelContext, localState = false }: DescribeOptions): string {
  const app = appToolNames(widget);
  const after: string[] = [];
  if (modelContext) after.push("- The user's changes to this state are reported to you automatically.");
  if (backend) {
    after.push(
      `- Read the current state with \`${GET_STATE_TOOL}\` and change it with \`${SET_STATE_TOOL}\`, passing the ` +
        "instance id from this tool's result. " +
        (python ? "The widget's Python validators and observers run, and the displayed" : "The displayed") +
        " widget updates within a few seconds.",
      `- If your client lists tools provided by the displayed widget (\`${app.get}\`, \`${app.set}\`), they act on it directly.`,
    );
  } else if (localState) {
    after.push(
      `- To change the displayed widget, call \`${SET_STATE_TOOL}\` with \`widget\` "${widget}", the instance id ` +
        "from this tool's result, and `state` holding only the keys to change. The change is applied in the " +
        "user's browser, to the displayed widget and to later displays of it.",
      `- If your client lists tools provided by the displayed widget (\`${app.get}\`, \`${app.set}\`), they act on it directly.`,
    );
  } else {
    after.push(
      `- To read or change the state of the displayed widget, use the tools it provides, \`${app.get}\` and ` +
        `\`${app.set}\`, if your client lists them.`,
      `- Otherwise, call \`${widget}\` again with the complete desired state; this displays a new copy of the widget.`,
    );
  }
  return (
    "Renders an interactive widget for the user. Arguments set the widget's initial state.\n\n" +
    `${stateSection(schema)}\n\nAfter the widget is displayed:\n${after.join("\n")}`
  );
}

/** Text content of the widget tool's result. */
export function resultText(widget: string, instance: string, stateJson: string, backend: boolean, localState = false): string {
  const app = appToolNames(widget);
  const how = backend
    ? `Read or change its state with \`${GET_STATE_TOOL}\` / \`${SET_STATE_TOOL}\` (instance "${instance}")` +
      ` or, if listed, \`${app.get}\` / \`${app.set}\`.`
    : localState
    ? `To ${localSetStateHow(widget, instance)}.`
    : `To change its state, use \`${app.set}\` if your client lists it; otherwise call \`${widget}\` again with the full state.`;
  return `Displayed the "${widget}" widget to the user (instance "${instance}"). Current state: ${stateJson}. ${how}`;
}

/** Descriptions of the app-provided tools registered by the displayed view. */
export function appToolDescriptions(widget: string, instance: string, schema: JsonSchema | undefined, python: boolean) {
  const where = `the "${widget}" widget currently displayed to the user (instance "${instance}")`;
  return {
    get: `Read the current state of ${where}.`,
    set:
      `Change the state of ${where}. Pass only the keys to change. The widget updates immediately in ` +
      `front of the user${python ? " (after its Python validators run)" : ""}, and the resulting state is returned.\n\n` +
      stateSection(schema),
  };
}

/**
 * Light validation of a state patch against the schema: unknown keys (when the schema is closed),
 * JSON types, and enums. The widget/backend stays the authority on everything else.
 */
export function validatePatch(patch: Record<string, unknown>, schema: JsonSchema | undefined): string[] {
  const props = (schema?.properties ?? {}) as Record<string, Record<string, unknown>>;
  const closed = schema?.additionalProperties === false;
  const errors: string[] = [];
  for (const [k, v] of Object.entries(patch)) {
    const p = props[k];
    if (!p) {
      if (closed) errors.push(`unknown key "${k}" (known: ${Object.keys(props).join(", ") || "none"})`);
      continue;
    }
    if (Array.isArray(p.enum) && !p.enum.some((e) => JSON.stringify(e) === JSON.stringify(v))) {
      errors.push(`"${k}" must be one of ${p.enum.map((e) => JSON.stringify(e)).join(", ")}`);
      continue;
    }
    const types = Array.isArray(p.type) ? p.type : typeof p.type === "string" ? [p.type] : null;
    if (types && !types.some((t) => matchesType(v, t as string))) errors.push(`"${k}" must be ${types.join(" or ")}`);
  }
  return errors;
}

function matchesType(v: unknown, t: string): boolean {
  switch (t) {
    case "integer":
      return Number.isInteger(v);
    case "number":
      return typeof v === "number" && Number.isFinite(v);
    case "string":
    case "boolean":
      return typeof v === t;
    case "array":
      return Array.isArray(v);
    case "object":
      return v !== null && typeof v === "object" && !Array.isArray(v);
    case "null":
      return v === null;
    default:
      return true;
  }
}
