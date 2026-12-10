# anymcpapp-example-bar-chart

An example for [anymcpapp](https://github.com/keller-mark/anymcpapp): a [D3](https://d3js.org) bar
chart written as an ordinary [anywidget](https://anywidget.dev), served as an MCP App.

**As an MCP server** (the Python server: data is cleaned by a validator, and the model can
change the displayed chart in place with `anymcpapp_set_state`):

```sh
uvx anymcpapp-example-bar-chart --stdio                 # stdio, for Claude Desktop / Claude Code / VS Code
uvx anymcpapp-example-bar-chart --port 3001             # Streamable HTTP at http://127.0.0.1:3001/mcp
claude mcp add bar-chart -- uvx anymcpapp-example-bar-chart --stdio
```

It accepts every `anymcpapp serve` option (`--host`, `--port`, `--public-url`, `--stdio`).

**As a Claude Desktop extension:** a double-clickable `.mcpb` bundle of this Python server. Claude
Desktop installs Python, anymcpapp and this package with uv the first time it runs:

```sh
uvx anymcpapp mcpb python anymcpapp_example_bar_chart:BarChart --with anymcpapp-example-bar-chart --name anymcpapp-example-bar-chart
```

For a serverless deployment (frontend-only, so without the validator and in-place
`anymcpapp_set_state` of the Python server), see the npm package: `npx -y anymcpapp-example-bar-chart scaffold cloudflare`.

**Before this package is published**, point the bundle at the example's source instead of PyPI.
Run from the root of a clone of the [anymcpapp repository](https://github.com/keller-mark/anymcpapp):

```sh
# From this checkout: the bundle installs the package from this path, so it works only on this
# machine (anymcpapp mcpb warns about it).
uvx anymcpapp mcpb python anymcpapp_example_bar_chart:BarChart --name anymcpapp-example-bar-chart \
  --with "anymcpapp-example-bar-chart @ file://$PWD/examples/bar-chart/python"
# From GitHub, once the example is pushed: works on any machine.
uvx anymcpapp mcpb python anymcpapp_example_bar_chart:BarChart --name anymcpapp-example-bar-chart \
  --with "anymcpapp-example-bar-chart @ git+https://github.com/keller-mark/anymcpapp@main#subdirectory=examples/bar-chart/python"
# The serverless project, from the frontend-only export in examples/bar-chart/exported/:
npx -y anymcpapp scaffold cloudflare examples/bar-chart/exported --name anymcpapp-example-bar-chart
```

`uv run examples/release.py mcpb bar-chart --local` builds both `.mcpb` kinds from the checkout into
`examples/dist/`.

**In a notebook:**

```python
from anymcpapp_example_bar_chart import BarChart

BarChart(
    data=[{"label": "Mon", "value": 12}, {"label": "Tue", "value": 19}],
    title="Orders per day",
    value_label="orders",
    sort="descending",
)
```

State (the tool's arguments): `data` (`[{"label", "value"}]`), `title`, `value_label`, `color`,
`sort` (`none` / `ascending` / `descending`) and `selected` (the label of the bar the user clicked).

The same widget without Python is on npm as
[`anymcpapp-example-bar-chart`](https://www.npmjs.com/package/anymcpapp-example-bar-chart).
