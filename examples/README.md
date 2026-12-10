# Examples

Each example starts where you would: **a Python package containing an
[anywidget](https://anywidget.dev), with no anymcpapp dependency**. Its README walks from there to
an MCP App, running anymcpapp with `uvx` / `npx` and never adding it to the package.

| directory | widget | what it shows |
|---|---|---|
| [`bar-chart/`](bar-chart) | a D3 bar chart (D3 imported from esm.sh) | the local workflow, step by step: try it, export it, scaffold a serverless project, build `.mcpb` bundles |
| [`todo-list/`](todo-list) | a React todo list (React + htm imported from esm.sh, no build step) | the same, for a React widget |
| [`vitessce/`](vitessce) | [Vitessce](https://vitessce.io) from a JSON view config | the same, for a widget that declares its data origins (`_csp`) and reads other Zarr stores through the server (`--proxy` / an `@command`) |
| [`published-counter/`](published-counter) | a step counter with bounds, history and a reset command | publishing the widget to PyPI and its export to npm, then deploying and bundling it by package name |
| [`counter/`](counter) | `Counter`, `Tripler`, `Clicker` | minimal widgets for the e2e tests and the snippets in [USAGE.md](../USAGE.md) |

## The local workflow

`bar-chart/`, `todo-list/` and `vitessce/` assume nothing is published. Each has this layout:

```
<example>/
  pyproject.toml          the package: depends on anywidget and traitlets only
  src/<module>/
    __init__.py           the anywidget class
    widget.js, widget.css its front end (_esm / _css)
```

From the example's directory (for `bar-chart/`):

```sh
# 1. Try it: anymcpapp's Python server, with the package installed from this directory
uvx --with-editable . anymcpapp --port 3001 bar_chart_widget:BarChart

# 2. Serverless: export the front end, then generate a project (cloudflare, aws, vercel, netlify, deno, gcp)
uvx --with-editable . anymcpapp export bar_chart_widget:BarChart --out mcpapp
npx -y anymcpapp scaffold cloudflare mcpapp --name bar-chart

# 3. Claude Desktop: a .mcpb bundle of the frontend-only server or of the Python server
npx -y anymcpapp mcpb node mcpapp --name bar-chart
uvx anymcpapp mcpb python bar_chart_widget:BarChart --include src/bar_chart_widget --name bar-chart
```

The bundles and the serverless project contain the widget's code, so they work on any machine.
`mcpapp/`, `anymcpapp-<target>/` and `*.mcpb` are generated (and gitignored here).

## The published workflow

[`published-counter/`](published-counter) publishes the same kind of package twice under one name
and version: the plain anywidget to PyPI (`python/`) and its `anymcpapp export` to npm (`npm/`).
Anyone can then run, deploy or bundle it by name, e.g.
`npx -y anymcpapp npm:anymcpapp-example-counter@0.1.0/counter.widget.json`.

[`release.py`](release.py) (a uv script) does the publishing for this repository:

```sh
uv run examples/release.py list                                   # published examples, names, versions
uv run examples/release.py version 0.2.0 published-counter        # set the version in pyproject.toml and package.json
uv run examples/release.py export                                 # regenerate npm/ from the Python class
uv run examples/release.py build                                  # export + wheel/sdist + npm tarball -> examples/dist/
uv run examples/release.py publish --dry-run                      # build, then `npm publish --dry-run` + `uv publish --dry-run`
uv run examples/release.py publish                                # for real
uv run examples/release.py mcpb [--local]                         # node + python .mcpb bundles -> examples/dist/
```

`build` refuses to run if the two packages' names or versions differ. `publish` uses your usual
credentials: `npm login` (or a token in `.npmrc`) and `UV_PUBLISH_TOKEN` (or trusted publishing).
Both registries reject re-publishing a version, so bump it first. `mcpb` builds bundles that
refer to the published packages, and `--local` builds them from this checkout instead.

Under an earlier layout, the bar chart was published as `anymcpapp-example-bar-chart` 0.1.0 (PyPI
and npm) and the todo list as `anymcpapp-example-todo-list` 0.1.0 (PyPI). Those releases stay
up (USAGE.md uses `npm:anymcpapp-example-bar-chart@0.1.0/...` as a hosted-ESM example), but they
are no longer updated.
