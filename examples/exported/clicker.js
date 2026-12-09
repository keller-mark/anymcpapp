
    function render({ model, el }) {
      const btn = document.createElement("button");
      const update = () => { btn.textContent = `${model.get("label")}: ${model.get("count")}`; };
      btn.addEventListener("click", () => {
        model.set("count", model.get("count") + 1);
        model.save_changes();
      });
      model.on("change:count", update);
      update();
      el.appendChild(btn);
    }
    export default { render };
    