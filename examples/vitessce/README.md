# vitessce-widget

[Vitessce](https://vitessce.io) (spatial and single-cell data visualization), written as an
ordinary [anywidget](https://anywidget.dev). Like the other
[anymcpapp](https://github.com/keller-mark/anymcpapp) examples, it starts as a Python package
containing an anywidget, with **no anymcpapp dependency** and nothing published.

It is a simplified version of `VitessceWidget` from
[vitessce-python](https://github.com/vitessce/vitessce-python). It takes a
[Vitessce view config](https://vitessce.io/docs/view-config-json/) as JSON, and has no
`VitessceConfig` object, local data server, plugins or page mode. Like vitessce-python's
`_zarr_get` / `_zarr_get_range` commands, it reads Zarr stores that the view can't reach through
the kernel or server (see [below](#where-data-can-come-from)).

```
vitessce/
  pyproject.toml                    depends on anywidget and traitlets only
  src/vitessce_widget/
    __init__.py                     class Vitessce(anywidget.AnyWidget)
    _proxy.py                       its anymcpapp_fetch command (stdlib only)
    widget.js, widget.css           its front end (_esm / _css), Vitessce imported from esm.sh
```

In a notebook:

```python
from vitessce_widget import Vitessce, SAMPLE_CONFIG

Vitessce(config=SAMPLE_CONFIG, height=500, theme="light")
```

State (the MCP tool's arguments): `config` (the view config, which the user's interactions,
such as zooming or selecting cell sets, update), `height` (pixels) and `theme` (`auto` / `light`
/ `dark`). A `@validate` rejects configs with data URLs the view can't load.

## From anywidget to MCP App

You need [uv](https://docs.astral.sh/uv/) and Node.js 20+. Run everything from this directory.
[`bar-chart/`](../bar-chart#from-anywidget-to-mcp-app) explains each step in more detail. Unlike
the other examples, this widget needs the fetch proxy (`--proxy`) when it runs frontend-only.

**1. Try it locally** with the Python server. The validator and the `anymcpapp_fetch` command
run, and the model can change the displayed view in place with `anymcpapp_set_state`:

```sh
uvx --with-editable . anymcpapp --port 3001 vitessce_widget:Vitessce   # http://127.0.0.1:3001/mcp
claude mcp add vitessce -- uvx --with-editable "$PWD" anymcpapp --stdio vitessce_widget:Vitessce
```

**2. Deploy it to a serverless platform.** Export the front end, then generate the project with
the fetch proxy, which takes the place of the `anymcpapp_fetch` command:

```sh
uvx --with-editable . anymcpapp export vitessce_widget:Vitessce --out mcpapp
npx -y anymcpapp scaffold cloudflare mcpapp --name vitessce --proxy   # or aws, vercel, netlify, deno, gcp
cd anymcpapp-cloudflare && npm install && npm run widgets             # then see its README.md to deploy
```

**3. Or package it for Claude Desktop** as a `.mcpb`. Use the frontend-only server (with the
fetch proxy) or the Python server (the package's source is bundled with `--include`, which needs
an anymcpapp release newer than 0.3.0):

```sh
npx -y anymcpapp mcpb node mcpapp --name vitessce --proxy                               # -> vitessce.mcpb
uvx anymcpapp mcpb python vitessce_widget:Vitessce --include src/vitessce_widget --name vitessce
```

## Where data can come from

MCP App views run under a Content Security Policy that only allows the origins a server declares.
This widget declares them in `Vitessce._csp` (from `DATA_DOMAINS`). Plain anywidget ignores
`_csp`; anymcpapp's servers use it, and `export` copies it into the manifest's `csp`:

| host | origins |
|---|---|
| vitessce.io | `https://vitessce.io`, `https://*.vitessce.io` |
| AWS S3 | `https://s3.amazonaws.com`, `https://*.s3.amazonaws.com`, and `https://s3.<region>.amazonaws.com`, `https://*.s3.<region>.amazonaws.com` for each region |
| Google Cloud Storage | `https://storage.googleapis.com`, `https://*.storage.googleapis.com` |
| Cloudflare R2 | `https://*.r2.dev`, `https://*.r2.cloudflarestorage.com` |

The view fetches from these directly, so the bucket must send CORS headers.

**Zarr stores on any other public https host** (`fileType`s containing `zarr`, such as
`anndata.zarr`, `spatialdata.zarr` and `image.ome-zarr`) are read through the server. The view
gives Vitessce a store for each one, whose `get` / `getRange` call
`experimental.invoke("anymcpapp_fetch", ...)`, batching up to 32 requests per call:

- **Python server (and Jupyter):** answered by `Vitessce.anymcpapp_fetch`, an
  `@anywidget.experimental.command`.
- **Frontend-only (`npx`, serverless, node `.mcpb`):** answered by the server's fetch proxy,
  which is opt-in: `npx anymcpapp --proxy`, `anymcpapp scaffold <target> --proxy` or
  `anymcpapp mcpb node --proxy`. Without it, the view says which stores it couldn't read.

Other file types (CSV, JSON, OME-TIFF, ...) and `*Url` options must be on the hosts above. The
Python server rejects a config with other URLs, and the view shows a warning listing them.

Vitessce decodes some formats (e.g. Blosc-compressed Zarr) with WebAssembly and runs some loaders
in Web Workers. Hosts whose CSP allows both (Claude.ai does) can show every format. Under the
strict CSP in the MCP Apps spec, those formats fail to load.
