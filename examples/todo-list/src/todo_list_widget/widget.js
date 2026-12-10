// A todo list in React, written as a plain anywidget front-end module (AFM).
// React comes from a pinned CDN URL and htm stands in for JSX, so there is no build step and
// the module stays portable. All state lives in the model: `items` ([{text, done}]), `title`
// and `filter`.
import * as React from "https://esm.sh/react@19.1.0";
import { createRoot } from "https://esm.sh/react-dom@19.1.0/client?deps=react@19.1.0";
import htm from "https://esm.sh/htm@3.1.1";

const html = htm.bind(React.createElement);
const { useEffect, useRef, useState, useSyncExternalStore } = React;

const FILTERS = [
  ["all", "All"],
  ["active", "Active"],
  ["done", "Done"],
];

/** Accepts [{text, done}] or plain strings; drops empty entries. */
function normalize(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (const item of items) {
    const text = String(typeof item === "string" ? item : item?.text ?? "").trim();
    if (text) out.push({ text, done: typeof item === "object" && item !== null && Boolean(item.done) });
  }
  return out;
}

/** `[value, setValue]` for one model key, re-rendering on `change:<key>` (like @anywidget/react). */
function useModelState(model, key) {
  const value = useSyncExternalStore(
    (onChange) => {
      model.on(`change:${key}`, onChange);
      return () => model.off(`change:${key}`, onChange);
    },
    () => model.get(key),
  );
  const set = (next) => {
    model.set(key, next);
    model.save_changes();
  };
  return [value, set];
}

function TodoItem({ item, onToggle, onEdit, onRemove }) {
  const [editing, setEditing] = useState(false);
  const input = useRef(null);
  useEffect(() => {
    if (editing) input.current?.select();
  }, [editing]);

  const finish = (commit) => {
    if (!editing) return;
    setEditing(false);
    const text = input.current.value.trim();
    if (commit && text !== item.text) text ? onEdit(text) : onRemove();
  };

  return html`
    <li className=${item.done ? "amx-done" : ""}>
      <input type="checkbox" checked=${item.done} onChange=${onToggle} aria-label=${`Done: ${item.text}`} />
      ${editing
        ? html`<input
            ref=${input}
            className="amx-edit"
            type="text"
            defaultValue=${item.text}
            aria-label="Edit todo"
            autoFocus
            onBlur=${() => finish(true)}
            onKeyDown=${(e) => {
              if (e.key === "Enter") finish(true);
              if (e.key === "Escape") finish(false);
            }}
          />`
        : html`<span className="amx-text" title="Double-click to edit" onDoubleClick=${() => setEditing(true)}>
            ${item.text}
          </span>`}
      <button type="button" className="amx-remove" aria-label=${`Delete ${item.text}`} onClick=${onRemove}>×</button>
    </li>
  `;
}

function TodoList({ model }) {
  const [rawItems, setItems] = useModelState(model, "items");
  const [title] = useModelState(model, "title");
  const [filter = "all", setFilter] = useModelState(model, "filter");
  const [draft, setDraft] = useState("");
  const items = normalize(rawItems);

  const update = (index, patch) => setItems(items.map((item, i) => (i === index ? { ...item, ...patch } : item)));
  const remove = (index) => setItems(items.filter((_, i) => i !== index));
  const add = (e) => {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    setItems([...items, { text, done: false }]);
    setDraft("");
  };

  const visible = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => filter === "all" || (filter === "done") === item.done);
  const left = items.filter((item) => !item.done).length;

  return html`
    ${title ? html`<h3 className="amx-title">${title}</h3>` : null}
    <form className="amx-new" onSubmit=${add}>
      <input
        type="text"
        placeholder="What needs doing?"
        aria-label="New todo"
        value=${draft}
        onChange=${(e) => setDraft(e.target.value)}
      />
      <button type="submit">Add</button>
    </form>
    <ul className="amx-items">
      ${visible.map(
        ({ item, index }) => html`<${TodoItem}
          key=${`${index}:${item.text}`}
          item=${item}
          onToggle=${(e) => update(index, { done: e.target.checked })}
          onEdit=${(text) => update(index, { text })}
          onRemove=${() => remove(index)}
        />`,
      )}
      ${visible.length ? null : html`<li className="amx-empty">${items.length ? "Nothing here." : "No todos yet."}</li>`}
    </ul>
    <div className="amx-footer">
      <span className="amx-count" aria-live="polite">${left} ${left === 1 ? "item" : "items"} left</span>
      <div className="amx-filters" role="group" aria-label="Filter">
        ${FILTERS.map(
          ([value, label]) => html`<button
            key=${value}
            type="button"
            aria-pressed=${value === filter}
            onClick=${() => setFilter(value)}
          >
            ${label}
          </button>`,
        )}
      </div>
      ${items.some((item) => item.done)
        ? html`<button type="button" onClick=${() => setItems(items.filter((item) => !item.done))}>Clear done</button>`
        : null}
    </div>
  `;
}

function render({ model, el }) {
  el.classList.add("amx-todo-list");
  const root = createRoot(el);
  root.render(html`<${TodoList} model=${model} />`);
  return () => root.unmount();
}

export default { render };
