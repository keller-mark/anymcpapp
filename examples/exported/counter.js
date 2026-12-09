
    function render({ model, el }) {
      const btn = document.createElement("button");
      const out = document.createElement("span");
      const update = () => {
        btn.textContent = `count is ${model.get("count")}`;
        out.textContent = ` doubled by Python: ${model.get("doubled")}`;
      };
      btn.addEventListener("click", () => {
        model.set("count", model.get("count") + 1);
        model.save_changes();
      });
      model.on("change:count", update);
      model.on("change:doubled", update);
      update();
      el.append(btn, out);
    }
    export default { render };
    