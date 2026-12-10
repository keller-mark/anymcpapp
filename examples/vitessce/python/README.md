# anymcpapp-example-vitessce

An example for [anymcpapp](https://github.com/keller-mark/anymcpapp): [Vitessce](https://vitessce.io)
(spatial and single-cell data visualization) written as an ordinary [anywidget](https://anywidget.dev),
served as an MCP App. It is a simplified version of `VitessceWidget` from
[vitessce-python](https://github.com/vitessce/vitessce-python): it takes a
[Vitessce view config](https://vitessce.io/docs/view-config-json/) as JSON, and has no
`VitessceConfig` object, local data server, plugins or page mode. Like vitessce-python's
`_zarr_get` / `_zarr_get_range` commands, it reads Zarr stores that the view can't reach through
the server (see below).

**As an MCP server** (the Python server: data URLs in the config are checked by a validator,
and the model can change the displayed view in place with `anymcpapp_set_state`):

```sh
uvx anymcpapp-example-vitessce --stdio                 # stdio, for Claude Desktop / Claude Code / VS Code
uvx anymcpapp-example-vitessce --port 3001             # Streamable HTTP at http://127.0.0.1:3001/mcp
claude mcp add vitessce -- uvx anymcpapp-example-vitessce --stdio
```

It accepts every `anymcpapp serve` option (`--host`, `--port`, `--public-url`, `--stdio`).

**As a Claude Desktop extension:** a double-clickable `.mcpb` bundle of this Python server. Claude
Desktop installs Python, anymcpapp and this package with uv the first time it runs:

```sh
uvx anymcpapp mcpb python anymcpapp_example_vitessce:Vitessce --with anymcpapp-example-vitessce --name anymcpapp-example-vitessce
```

For a serverless deployment (frontend-only, so without the validator and in-place
`anymcpapp_set_state` of the Python server), see the npm package: `npx -y anymcpapp-example-vitessce scaffold cloudflare`.

**Before this package is published**, point the bundle at the example's source instead of PyPI.
Run from the root of a clone of the [anymcpapp repository](https://github.com/keller-mark/anymcpapp):

```sh
# From this checkout: the bundle installs the package from this path, so it works only on this
# machine (anymcpapp mcpb warns about it).
uvx anymcpapp mcpb python anymcpapp_example_vitessce:Vitessce --name anymcpapp-example-vitessce \
  --with "anymcpapp-example-vitessce @ file://$PWD/examples/vitessce/python"
# From GitHub, once the example is pushed: works on any machine.
uvx anymcpapp mcpb python anymcpapp_example_vitessce:Vitessce --name anymcpapp-example-vitessce \
  --with "anymcpapp-example-vitessce @ git+https://github.com/keller-mark/anymcpapp@main#subdirectory=examples/vitessce/python"
# The serverless project, from the frontend-only export in examples/vitessce/exported/:
npx -y anymcpapp scaffold cloudflare examples/vitessce/exported --name anymcpapp-example-vitessce --proxy
```

`uv run examples/release.py mcpb vitessce --local` builds both `.mcpb` kinds from the checkout into
`examples/dist/`.

**In a notebook:**

```python
from anymcpapp_example_vitessce import Vitessce, SAMPLE_CONFIG

Vitessce(config=SAMPLE_CONFIG, height=500, theme="light")
```

State (the tool's arguments): `config` (the view config; the user's interactions, such as
zooming or selecting cell sets, update it), `height` (pixels) and `theme` (`auto` / `light` / `dark`).

## Where data can come from

MCP App views run under a Content Security Policy that only allows the origins a server declares.
This widget declares (`Vitessce._csp`, from `DATA_DOMAINS`):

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

- **Python server:** answered by `Vitessce.anymcpapp_fetch` (an `@anywidget.experimental.command`).
- **npx / serverless / `.mcpb`:** answered by the server's fetch proxy, which is opt-in: `npx anymcpapp --proxy`,
  `anymcpapp scaffold <target> --proxy` or `anymcpapp mcpb node --proxy`. Without it, the view says which stores it couldn't read.

Other file types (CSV, JSON, OME-TIFF, ...) and `*Url` options must be on the hosts above. The
Python server rejects a config with other URLs, and the view shows a warning listing them.

Vitessce decodes some formats (e.g. Blosc-compressed Zarr) with WebAssembly and runs some loaders
in Web Workers. Hosts whose CSP allows both (Claude.ai does) can show every format; under the
strict CSP in the MCP Apps spec, those formats fail to load.

The same widget without Python is on npm as
[`anymcpapp-example-vitessce`](https://www.npmjs.com/package/anymcpapp-example-vitessce).
