# published-counter

The other examples ([`bar-chart/`](../bar-chart), [`todo-list/`](../todo-list),
[`vitessce/`](../vitessce)) build everything from a local checkout of the widget's package. This
one shows the next step: **publish the widget to PyPI and its export to npm, then refer to them
by name**. Users can then run your MCP App, deploy it, or build a `.mcpb` without cloning
anything.

The widget is a step counter (`+` / `−` buttons, bounds, a sparkline of recent values and a reset
button) that leans on Python: a `@validate` keeps `count` within the bounds, an `@observe`
records `history`, and `reset` is an `@anywidget.experimental.command`. Its view handles
frontend-only serving on its own (it clamps and resets without Python, but keeps no history).

```
published-counter/
  python/                           PyPI package anymcpapp-example-counter: the plain anywidget
    pyproject.toml                  depends on anywidget and traitlets only
    src/anymcpapp_example_counter/
      __init__.py                   class Counter(anywidget.AnyWidget)
      widget.js, widget.css         its front end (_esm / _css)
  npm/                              npm package anymcpapp-example-counter: the widget's export
    package.json, README.md         (no dependencies, no code of its own)
    counter.js, .css, .widget.json  written by `anymcpapp export` (not committed; see step 1)
```

Neither package depends on anymcpapp. Users run anymcpapp from `uvx` / `npx`.

## 1. Publish

Run these from the root of the anymcpapp repository. They're what you would run in your own
package's repository, with your own paths and names.

**PyPI**: the Python package, unchanged.

```sh
uv build examples/published-counter/python --out-dir dist/counter
uv publish dist/counter/*
```

**npm**: the frontend-only export, for the JavaScript server (`npx`, serverless, node `.mcpb`).

```sh
uvx --with-editable examples/published-counter/python anymcpapp export anymcpapp_example_counter:Counter \
  --out examples/published-counter/npm
npm publish --access public examples/published-counter/npm
```

Give both packages the same version and republish both whenever the widget changes. In this
repository, [`release.py`](../release.py) does all of this and refuses to build if the versions
differ:

```sh
uv run examples/release.py version 0.1.1 published-counter
uv run examples/release.py publish published-counter --dry-run   # then without --dry-run
```

## 2. Use the published packages

Nothing below needs a clone. Pin versions so that what users get doesn't change under them.

**Local MCP server.** The Python server installs the widget from PyPI. The frontend-only server
loads the export from npm through the jsDelivr CDN:

```sh
uvx --with anymcpapp-example-counter==0.1.0 anymcpapp --stdio anymcpapp_example_counter:Counter
npx -y anymcpapp npm:anymcpapp-example-counter@0.1.0/counter.widget.json
claude mcp add counter -- uvx --with anymcpapp-example-counter==0.1.0 anymcpapp --stdio anymcpapp_example_counter:Counter
```

**Serverless.** The project's `widgets/` holds only the manifest, which points at the npm
package. The widget's view loads its code from the CDN:

```sh
npx -y anymcpapp scaffold cloudflare npm:anymcpapp-example-counter@0.1.0/counter.widget.json --name counter
cd anymcpapp-cloudflare && npm install && npm run widgets    # then see its README.md to deploy
```

To ship a new version, publish it and update the version in the URLs in the project's
`widgets/*.widget.json`. If the widget's state changed, also update `inputSchema` there. Then run
`npm run widgets` and deploy again.

**Claude Desktop (`.mcpb`).** These bundles contain only the server. The node bundle loads the
widget from the CDN when it is shown. Claude Desktop installs the python bundle's dependencies,
including the widget's PyPI package, with uv on first launch:

```sh
npx -y anymcpapp mcpb node npm:anymcpapp-example-counter@0.1.0/counter.widget.json --name counter
uvx anymcpapp mcpb python anymcpapp_example_counter:Counter --with anymcpapp-example-counter==0.1.0 --name counter
```

`uv run examples/release.py mcpb published-counter` builds both into `examples/dist/`, and
`--local` builds them from this checkout instead (before publishing).

## Before you publish

From a clone, you can use the local workflow of the other examples (run from
`examples/published-counter/`):

```sh
uvx --with-editable ./python anymcpapp --port 3001 anymcpapp_example_counter:Counter
uvx --with-editable ./python anymcpapp export anymcpapp_example_counter:Counter --out npm
npx -y anymcpapp npm/counter.widget.json
```
