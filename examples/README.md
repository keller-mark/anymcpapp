# Examples

| directory | widget | PyPI (`uvx`) | npm (`npx`) |
|---|---|---|---|
| [`counter/`](counter) | `Counter`, `Tripler`, `Clicker`: minimal widgets used by the e2e tests | (not published) | (not published) |
| [`bar-chart/`](bar-chart) | a D3 bar chart (D3 imported from esm.sh) | `anymcpapp-example-bar-chart` | `anymcpapp-example-bar-chart` |
| [`todo-list/`](todo-list) | a React todo list (React + htm imported from esm.sh, no build step) | `anymcpapp-example-todo-list` | `anymcpapp-example-todo-list` |
| [`vitessce/`](vitessce) | [Vitessce](https://vitessce.io) from a JSON view config (imported from esm.sh; data on vitessce.io, S3, GCS or R2, declared with `_csp`; Zarr stores elsewhere through the server's fetch proxy / an `@command`) | `anymcpapp-example-vitessce` | `anymcpapp-example-vitessce` |

Each published example has the same layout:

```
<example>/
  python/                   PyPI package anymcpapp-example-<example>
    pyproject.toml          [project.scripts] runs the anymcpapp Python server with the widget;
                            [tool.anymcpapp-example] widget = "module:Class" (read by release.py)
    src/anymcpapp_example_<example>/
      __init__.py           the anywidget class (+ main())
      widget.js, widget.css its front-end module, loaded with _esm = Path(...)
  exported/                 npm package anymcpapp-example-<example>
    package.json, bin.mjs   bin runs `anymcpapp [command] [options] <this directory>`
                            (serve, static, bundle, scaffold, mcpb; named after the package)
    <tool>.js/.css/.widget.json   written by `anymcpapp export` (don't edit by hand)
```

The Python class is the source of truth. `exported/` is its frontend-only export, so edit
`widget.js` / `widget.css` / the traits and re-export.

## Try them

```sh
uvx anymcpapp-example-bar-chart --stdio      # Python server (validators/observers run; in-place set_state)
npx -y anymcpapp-example-bar-chart           # frontend-only server (stateless)
```

Deploy one to a serverless free tier, or package it for Claude Desktop, with the `scaffold` and
`mcpb` commands of the anymcpapp CLIs (see each example's README):

```sh
npx -y anymcpapp-example-bar-chart scaffold cloudflare   # → anymcpapp-cloudflare/ (or aws, vercel, netlify, deno, gcp)
npx -y anymcpapp-example-bar-chart mcpb node             # → anymcpapp-example-bar-chart.mcpb (frontend-only server)
uvx anymcpapp mcpb python anymcpapp_example_bar_chart:BarChart --with anymcpapp-example-bar-chart \
  --name anymcpapp-example-bar-chart                     # → the same, with the Python server
```

From this checkout, without publishing:

```sh
uv run --with-editable python --with-editable examples/bar-chart/python anymcpapp-example-bar-chart --stdio
node js/dist/cli.js examples/bar-chart/exported    # after building js/ (pnpm run build:all)
node js/dist/cli.js scaffold cloudflare examples/bar-chart/exported --out /tmp/bar-chart-cloudflare
```

## Release

`release.py` (a uv script) does every step for one or more examples (default: all):

```sh
uv run examples/release.py list                      # examples, package names, versions
uv run examples/release.py version 0.2.0 bar-chart   # set the version in pyproject.toml and package.json
uv run examples/release.py export                    # regenerate exported/ from the Python classes
uv run examples/release.py build                     # export + wheel/sdist + npm tarball -> examples/dist/
uv run examples/release.py publish --dry-run         # build, then `npm publish --dry-run` + `uv publish --dry-run`
uv run examples/release.py publish                   # for real
```

The npm and PyPI packages always share a name and version (`build` refuses otherwise). `publish`
uses your usual credentials: `npm login` (or a token in `.npmrc`) and `UV_PUBLISH_TOKEN` (or
trusted publishing). Both registries reject re-publishing a version, so bump it first.

To add an example: copy `bar-chart/` to `<name>/`, rename the module and class, set `name` and
`[tool.anymcpapp-example] widget` in `python/pyproject.toml`, update `exported/package.json`
(`name`, `bin`, `repository.directory`), delete the old
exported files, and run `uv run examples/release.py export <name>`.

## Portable `.mcpb` bundles from the published packages

Once an example is published, `mcpb` builds two Claude Desktop bundles that refer to it only by
its published name, so they install on any machine (see
[Portable `.mcpb` bundles](../USAGE.md#portable-mcpb-bundles)):

```sh
(cd js && pnpm install && pnpm run build)   # anymcpapp mcpb (from this checkout) bundles js/dist
uv run examples/release.py mcpb bar-chart
# -> examples/dist/anymcpapp-example-bar-chart-node.mcpb    (frontend-only server, bundled)
# -> examples/dist/anymcpapp-example-bar-chart-python.mcpb  (Python server, installed by uv)
```

These run the equivalent of:

```sh
npx anymcpapp mcpb node npm:anymcpapp-example-bar-chart@0.1.0/bar_chart.widget.json
uvx anymcpapp mcpb python anymcpapp_example_bar_chart:BarChart --with anymcpapp-example-bar-chart==0.1.0
```

- **node**: the manifest, ESM and CSS are fetched from jsDelivr when a widget is shown, and D3 /
  React from esm.sh. The bundle contains only the server.
- **python**: the bundle contains anymcpapp and a `pyproject.toml` that depends on the pinned
  PyPI package. Claude Desktop installs it with uv on first launch.

`--local` builds from this checkout instead, before anything is published: the node bundle
inlines the exported files (portable), and the python bundle depends on the local
`examples/<example>/python` path (works only on this machine; `anymcpapp mcpb` warns about it).
