# bar-chart-widget

A [D3](https://d3js.org) bar chart, written as an ordinary [anywidget](https://anywidget.dev).
This directory is the starting point the [anymcpapp](https://github.com/keller-mark/anymcpapp)
examples assume: a Python package containing an anywidget, with **no anymcpapp dependency**
and nothing published anywhere. The steps below turn it into an MCP App without changing it.

```
bar-chart/
  pyproject.toml                    depends on anywidget and traitlets only
  src/bar_chart_widget/
    __init__.py                     class BarChart(anywidget.AnyWidget)
    widget.js, widget.css           its front end (_esm / _css), D3 imported from esm.sh
```

In a notebook:

```python
from bar_chart_widget import BarChart

BarChart(
    data=[{"label": "Mon", "value": 12}, {"label": "Tue", "value": 19}],
    title="Orders per day",
    value_label="orders",
    sort="descending",
)
```

State (the MCP tool's arguments): `data` (`[{"label", "value"}]`), `title`, `value_label`,
`color`, `sort` (`none` / `ascending` / `descending`) and `selected` (the label of the bar the
user clicked). A `@validate` cleans `data` and an `@observe` clears a stale `selected`.

## From anywidget to MCP App

You need [uv](https://docs.astral.sh/uv/) (for `uvx`) and Node.js 20+ (for `npx`). Run
everything from this directory. anymcpapp runs from `uvx` / `npx`: it is never added to the
package.

### 1. Try it locally

Serve the class with anymcpapp's Python server, which installs this package from the directory
(`--with-editable .`). The validator and observer run, and the model can change the displayed
chart in place with `anymcpapp_set_state`:

```sh
uvx --with-editable . anymcpapp --port 3001 bar_chart_widget:BarChart   # http://127.0.0.1:3001/mcp
claude mcp add bar-chart -- uvx --with-editable "$PWD" anymcpapp --stdio bar_chart_widget:BarChart
```

### 2. Deploy it to a serverless platform

Serverless functions run anymcpapp's frontend-only (JavaScript) server, so first export the
widget's front end: its ESM, CSS, and a manifest with the tool's input schema (from the
traitlets) and initial state.

```sh
uvx --with-editable . anymcpapp export bar_chart_widget:BarChart --out mcpapp
# -> mcpapp/bar_chart.js, mcpapp/bar_chart.css, mcpapp/bar_chart.widget.json
```

`export` warns that `_clean_data` and `_drop_stale_selection` won't run: frontend-only servers
have no Python. This widget's view handles untidy data itself, so it works without them.

Then generate the serverless project (`cloudflare`, `aws`, `vercel`, `netlify`, `deno` or `gcp`):

```sh
npx -y anymcpapp scaffold cloudflare mcpapp --name bar-chart   # -> anymcpapp-cloudflare/
cd anymcpapp-cloudflare
npm install && npm run widgets
npm run local                                                   # optional: http://127.0.0.1:3001/mcp
```

The widget's files are copied into the project, which doesn't need this package or Python. Its
`README.md` lists the deploy commands for the platform, and options such as `--state` (the
model changes displayed widgets in place) are described in
[USAGE.md](../../USAGE.md#serverless).

### 3. Or package it for Claude Desktop (`.mcpb`)

An [MCP Bundle](https://github.com/anthropics/mcpb) installs with a double-click. Either kind
works on any machine, because the widget's code is inside the bundle.

**Frontend-only server**, built from the export of step 2. Claude Desktop runs it with its
built-in Node.js, so users need nothing installed:

```sh
npx -y anymcpapp mcpb node mcpapp --name bar-chart              # -> bar-chart.mcpb
```

**Python server**, so the validator and observer run. `--include` puts the package's source in
the bundle. Claude Desktop installs Python and the dependencies with uv when the bundle first
runs:

```sh
uvx anymcpapp mcpb python bar_chart_widget:BarChart --include src/bar_chart_widget --name bar-chart
```

Bundling a package with `--include` needs an anymcpapp release newer than 0.3.0. If your
package has dependencies besides anywidget and traitlets, add them with `--with PKG`.

## Next: publishing

Once the package is on PyPI and its export is on npm, the same commands can refer to them by name
instead of local paths. See [`published-counter/`](../published-counter).
