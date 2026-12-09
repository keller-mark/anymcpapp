// A D3 bar chart, written as a plain anywidget front-end module (AFM).
// D3 comes from a pinned CDN URL, so this file needs no bundler and stays portable.
import * as d3 from "https://esm.sh/d3@7.9.0";

const MARGIN = { top: 28, right: 16, bottom: 44, left: 52 };
const HEIGHT = 320;
const MAX_BAR = 24; // bars never fill their band; the rest is air
const RADIUS = 4; // rounded data-end, square at the baseline

/** Accepts [{label, value}], [[label, value]] or {label: value}; drops anything unusable. */
function normalize(data) {
  if (data && !Array.isArray(data) && typeof data === "object") data = Object.entries(data);
  if (!Array.isArray(data)) return [];
  const out = [];
  for (const d of data) {
    const [label, value] = Array.isArray(d) ? d : [d?.label ?? d?.name, d?.value];
    const v = Number(value);
    if (label == null || String(label) === "" || !Number.isFinite(v)) continue;
    out.push({ label: String(label), value: v });
  }
  return out;
}

function sorted(data, order) {
  if (order === "ascending") return [...data].sort((a, b) => a.value - b.value);
  if (order === "descending") return [...data].sort((a, b) => b.value - a.value);
  return data;
}

/** A bar whose end away from zero is rounded and whose baseline end is square. */
function barPath(x, w, y0, y1) {
  const h = Math.abs(y1 - y0);
  const r = Math.min(RADIUS, w / 2, h);
  if (h === 0) return `M${x},${y0}h${w}`;
  if (y1 < y0) {
    // grows up
    return `M${x},${y0}V${y1 + r}Q${x},${y1} ${x + r},${y1}H${x + w - r}Q${x + w},${y1} ${x + w},${y1 + r}V${y0}Z`;
  }
  // negative value: grows down
  return `M${x},${y0}V${y1 - r}Q${x},${y1} ${x + r},${y1}H${x + w - r}Q${x + w},${y1} ${x + w},${y1 - r}V${y0}Z`;
}

const fmt = d3.format(",.4~g");

function render({ model, el }) {
  el.classList.add("amx-bar-chart");
  const title = document.createElement("div");
  title.className = "amx-title";
  const chart = document.createElement("div");
  chart.className = "amx-chart";
  const tooltip = document.createElement("div");
  tooltip.className = "amx-tooltip";
  tooltip.hidden = true;
  const status = document.createElement("div");
  status.className = "amx-status";
  status.setAttribute("aria-live", "polite");
  const details = document.createElement("details");
  details.innerHTML = "<summary>Show table</summary>";
  const table = document.createElement("table");
  details.append(table);
  chart.append(tooltip);
  el.append(title, chart, status, details);

  const svg = d3.select(chart).append("svg").attr("role", "group");
  const grid = svg.append("g").attr("class", "amx-grid");
  const bars = svg.append("g").attr("class", "amx-bars");
  const labels = svg.append("g").attr("class", "amx-values");
  const xAxis = svg.append("g").attr("class", "amx-axis");
  const yLabel = svg.append("text").attr("class", "amx-axis-label");
  let width = el.clientWidth || 560;
  let first = true;

  const select = (label) => {
    model.set("selected", model.get("selected") === label ? "" : label);
    model.save_changes();
  };

  const showTip = (event, d) => {
    tooltip.hidden = false;
    tooltip.textContent = "";
    const name = document.createElement("strong");
    name.textContent = d.label;
    tooltip.append(name, ` ${fmt(d.value)}`);
    const box = chart.getBoundingClientRect();
    const target = event.currentTarget.getBoundingClientRect();
    const left = Math.min(Math.max(target.left + target.width / 2 - box.left, 60), box.width - 60);
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${target.top - box.top - 8}px`;
  };
  const hideTip = () => (tooltip.hidden = true);

  function draw() {
    const data = sorted(normalize(model.get("data")), model.get("sort"));
    const selected = model.get("selected") || "";
    const color = model.get("color") || "";
    const valueLabel = model.get("value_label") || "";
    title.textContent = model.get("title") || "";
    title.hidden = !title.textContent;
    el.style.setProperty("--amx-bar", color || "var(--amx-series-1)");

    const innerW = Math.max(width - MARGIN.left - MARGIN.right, 80);
    const innerH = HEIGHT - MARGIN.top - MARGIN.bottom;
    svg.attr("viewBox", `0 0 ${width} ${HEIGHT}`).attr("width", width).attr("height", HEIGHT);
    svg.attr("aria-label", `${title.textContent || "Bar chart"}: ${data.length} bars`);

    const x = d3.scaleBand().domain(data.map((d) => d.label)).range([MARGIN.left, MARGIN.left + innerW]).padding(0.2);
    const [lo, hi] = d3.extent([0, ...data.map((d) => d.value)]);
    // Leave room under negative bars for their value labels.
    const y = d3.scaleLinear().domain([lo, hi || 1]).nice().range([MARGIN.top + innerH - (lo < 0 ? 16 : 0), MARGIN.top]);
    const bw = Math.min(x.bandwidth(), MAX_BAR);
    const bx = (d) => x(d.label) + (x.bandwidth() - bw) / 2;
    const t = svg.transition().duration(first ? 0 : 400);
    first = false;

    // Recessive horizontal gridlines with value ticks; the zero line is the baseline.
    grid.attr("transform", `translate(${MARGIN.left},0)`)
      .transition(t)
      .call(d3.axisLeft(y).ticks(5).tickSize(-innerW).tickFormat(d3.format("~s")))
      .call((g) => g.select(".domain").remove())
      .call((g) => g.selectAll(".tick line").attr("class", (v) => (v === 0 ? "amx-zero" : null)));

    // Category axis; thin out labels when they would collide.
    const every = Math.ceil(data.length / Math.max(1, Math.floor(innerW / 48)));
    xAxis.attr("transform", `translate(0,${MARGIN.top + innerH})`)
      .transition(t)
      .call(d3.axisBottom(x).tickSize(0).tickPadding(8).tickValues(data.filter((_, i) => i % every === 0).map((d) => d.label)))
      .call((g) => g.select(".domain").remove());

    yLabel.attr("x", MARGIN.left).attr("y", MARGIN.top - 12).text(valueLabel);

    bars.selectAll("path")
      .data(data, (d) => d.label)
      .join(
        (enter) => enter.append("path")
          .attr("tabindex", 0)
          .attr("role", "button")
          .attr("d", (d) => barPath(bx(d), bw, y(0), y(0)))
          .on("pointerenter", showTip)
          .on("pointerleave", hideTip)
          .on("focus", showTip)
          .on("blur", hideTip)
          .on("click", (_, d) => select(d.label))
          .on("keydown", (event, d) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              select(d.label);
            }
          }),
        (update) => update,
        (exit) => exit.transition(t).attr("opacity", 0).remove(),
      )
      .attr("aria-label", (d) => `${d.label}: ${fmt(d.value)}${d.label === selected ? " (selected)" : ""}`)
      .attr("aria-pressed", (d) => String(d.label === selected))
      .classed("amx-selected", (d) => d.label === selected)
      .classed("amx-dimmed", (d) => selected !== "" && d.label !== selected)
      .transition(t)
      .attr("d", (d) => barPath(bx(d), bw, y(0), y(d.value)));

    // Selective direct labels: every value when there are few bars, otherwise only the selected one.
    const labelled = data.length <= 12 ? data : data.filter((d) => d.label === selected);
    labels.selectAll("text")
      .data(labelled, (d) => d.label)
      .join("text")
      .attr("text-anchor", "middle")
      .text((d) => fmt(d.value))
      .transition(t)
      .attr("x", (d) => x(d.label) + x.bandwidth() / 2)
      .attr("y", (d) => (d.value >= 0 ? y(d.value) - 6 : y(d.value) + 14));

    status.textContent = selected ? `Selected: ${selected}` : data.length ? "Click a bar to select it." : "No data.";

    table.innerHTML = "";
    const head = table.createTHead().insertRow();
    for (const h of ["Label", valueLabel || "Value"]) head.append(Object.assign(document.createElement("th"), { textContent: h }));
    const body = table.createTBody();
    for (const d of data) {
      const row = body.insertRow();
      row.insertCell().textContent = d.label;
      row.insertCell().textContent = fmt(d.value);
    }
  }

  const ro = new ResizeObserver(([entry]) => {
    const w = Math.round(entry.contentRect.width);
    if (w > 0 && Math.abs(w - width) > 1) {
      width = w;
      draw();
    }
  });
  ro.observe(el);
  for (const key of ["data", "title", "color", "sort", "selected", "value_label"]) model.on(`change:${key}`, draw);
  draw();
  return () => ro.disconnect();
}

export default { render };
