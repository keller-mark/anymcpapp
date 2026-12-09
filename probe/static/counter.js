// A plain AFM (anywidget front-end module), unmodified from the style used in Jupyter.
function render({ model, el }) {
  const btn = document.createElement("button");
  const label = () => `count is ${model.get("count")}`;
  btn.textContent = label();
  btn.addEventListener("click", () => {
    model.set("count", model.get("count") + 1);
    model.save_changes();
  });
  model.on("change:count", () => {
    btn.textContent = label();
  });
  el.appendChild(btn);
  return () => btn.remove();
}
export default { render };
