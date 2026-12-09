# anymcpapp

🎉 Reuse current or future Anywidgets as MCP Apps.

**Goal**: ES modules that follow the [Anywidget](https://github.com/manzt/anywidget) Front-end Module (AFM)
[specification](https://github.com/manzt/anywidget/blob/main/paper/paper.md#a-standard-for-widget-front-end-modules) (`export default { initialize, render }`) should be usable as [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) with minimal extra work.

**Why**: Development of MCP Apps currently involves a lot of boilerplate setup code and security considerations. There may already be an Anywidget for your use case. The AFM spec satisfies most of what you want when developing an MCP App, in terms of state management and I/O. Notice how [galleries of MCP App examples](https://github.com/modelcontextprotocol/ext-apps#examples) are eerily reminiscent of [showcases of Anywidgets](https://anywidget.dev/en/community/): maps, charts, sliders, rich media, etc.

**Caveats**: Each MCP App still needs a server-side component, since the protocol involves making POST requests with dynamic IDs in their bodies. Therefore we cannot just host static files (e.g., on GH Pages or AWS S3) and trick the MCP Clients that connect via HTTP such as claude.ai into rendering the static `ui://` HTML that our statically-served files specify. The next-best solution seems to be:
- If you only need your MCP App to work in Claude Desktop (or any clients that allows stdio-based MCP): Use the local stateless `npx`-based NodeJS anymcpapp server.
- If you need your MCP App to work in Claude.ai (the web app, or any client that only allows HTTP-based MCP): Use the free tier of a serverless platform such as AWS Lambda, Cloudflare, etc. with the Infrastructure-as-Code files provided here.

If you work at Anthropic and you are reading this: please update the MCP App protocol so that it is compatible with hosting app definitions in static file hosting services such as GitHub Pages or AWS S3. I do not want to maintain a server just to serve what is effectively a static string value (my ESM/HTML string).

## Usage

### Frontend-only (default): `npx anymcpapp`

Most AFM widgets keep their logic in the ES module. Serve them with the stateless npm server.
Nobody has to host a backend: each user runs it locally over stdio, or anyone can deploy it
serverless. Widget state lives in the view, and the user's changes are reported to the model.

```sh
npx anymcpapp ./my-widget.js                    # a local AFM file
npx anymcpapp npm:some-pkg@1.2.3/dist/widget.js # an AFM module on npm (loaded via cdn.jsdelivr.net)
npx anymcpapp counter.widget.json               # a manifest (below)
npx anymcpapp --http --port 3001 counter.widget.json   # Streamable HTTP at /mcp instead of stdio
```

Claude Desktop (`claude_desktop_config.json`):

```json
{ "mcpServers": { "my-widgets": { "command": "npx", "args": ["-y", "anymcpapp", "/abs/path/counter.widget.json"] } } }
```

A manifest names the tool, points at the ESM/CSS (path relative to the manifest, URL, or
`npm:` specifier), and gives a JSON Schema for the tool arguments (they become the initial state):

```json
{
  "name": "counter",
  "description": "A button that counts clicks.",
  "esm": "./counter.js",
  "css": "./counter.css",
  "inputSchema": {
    "type": "object",
    "properties": { "count": { "type": "integer", "default": 0, "description": "Starting count" } },
    "additionalProperties": false
  },
  "initialState": { "_internal": "not a tool argument" },
  "csp": { "connectDomains": ["https://data.example.org"] }
}
```

**Existing anywidget classes** can be exported to that format (ESM + CSS + manifest with a schema
generated from the traits):

```sh
uvx --with my-widget-package anymcpapp export my_widget_package:MyWidget --out widgets/
npx anymcpapp widgets/my_widget.widget.json
```

`export` warns when the class has Python-side behaviour (`@validate`, `@observe`, `@command`,
binary traits), because that doesn't run frontend-only.

Frontend-only limits: `model.send()` is a no-op, `experimental.invoke()` rejects, and Python code
doesn't run. For those, use the Python server.

### What the model knows about widget state

Every widget tool describes its state to the model: each key from the schema (type, default,
description), and how to read and change it after the widget is displayed.

| | frontend-only (`npx anymcpapp`, serverless, static) | Python server (`uvx anymcpapp`) |
|---|---|---|
| set initially | widget tool arguments | widget tool arguments |
| user's changes | pushed into the model's context | pushed into the model's context |
| read / change the live widget | `<widget>_get_state` / `<widget>_set_state`, provided by the view (needs a host that supports app-provided tools) | `anymcpapp_get_state` / `anymcpapp_set_state` (Python validators and observers run; the view syncs within seconds), plus the view's tools |
| fallback | call the widget tool again with the full state (shows a new copy) | — |

`<widget>_set_state` takes only the keys to change, checks them against the schema (unknown
keys, types, enums), applies them like one Jupyter update message, and returns the resulting state.
App-provided tools come from the MCP Apps draft spec. Hosts don't advertise support, so the
model is told to use them "if your client lists them".

### Publish widgets as static files (no server at all)

Put your widgets on GitHub Pages (or S3, R2, any static host). Each user's MCP client then runs the
generic `npx anymcpapp` against the published index, so you host and maintain nothing dynamic:

```sh
npx anymcpapp static --out docs counter.widget.json chart.widget.json
git add docs && git commit -m "Publish widgets" && git push
# GitHub: Settings → Pages → Deploy from a branch → main, /docs
```

This writes the widget files, a `widgets.json` index, and an `index.html` page that shows
copy-paste client config with the real URL. Users add one line:

```json
{ "mcpServers": { "my-widgets": { "command": "npx", "args": ["-y", "anymcpapp", "https://you.github.io/repo/widgets.json"] } } }
```

(Claude Code: `claude mcp add my-widgets -- npx -y anymcpapp https://you.github.io/repo/widgets.json`.)

How it works:
- The local server reads the index when it starts.
- The view imports each widget's ESM/CSS straight from your site, so pushing an update
  reaches users without any action on their part.
- The site's origin is added to each widget's CSP automatically, along with any absolute
  `import` URLs in the ESM.
- The host must send CORS headers. GitHub Pages does; on S3/R2, allow GET from `*`.
- This works in clients that run local MCP servers (Claude Desktop, Claude Code, VS Code,
  Cursor). For Claude.ai web/mobile, which need a remote URL, use a serverless deployment
  (below).

### With Python (opt-in): `uvx anymcpapp`

For widgets that need Python (validators, observers, `@anywidget.experimental.command`,
computing data in response to the user), whoever needs it runs the Python server: users locally,
or the widget's author. It hosts unmodified anywidget classes:

```python
# my_widgets.py
import anywidget, traitlets

class Counter(anywidget.AnyWidget):
    """A button that counts clicks."""
    _esm = """
    function render({ model, el }) {
      const btn = document.createElement("button");
      btn.textContent = `count is ${model.get("count")}`;
      btn.onclick = () => { model.set("count", model.get("count") + 1); model.save_changes(); };
      model.on("change:count", () => { btn.textContent = `count is ${model.get("count")}`; });
      el.appendChild(btn);
    }
    export default { render };
    """
    count = traitlets.Int(0, help="Starting count").tag(sync=True)

    @traitlets.validate("count")
    def _cap(self, proposal):
        return min(proposal["value"], 100)
```

```sh
uvx --with-editable . anymcpapp my_widgets:Counter --stdio   # Claude Desktop
uvx --with-editable . anymcpapp my_widgets:Counter           # http://127.0.0.1:3001/mcp
uvx --with-editable . anymcpapp my_widgets:Counter --public-url https://<tunnel-or-deployment>
```

or from Python:

```python
from anymcpapp import AnyMcpApp
app = AnyMcpApp("my widgets", public_url="https://...")
app.add_widget(Counter, model_context=True, csp={"connectDomains": ["https://data.example.org"]})
app.run()
```

Each widget becomes a tool (`counter`) whose optional parameters are its public sync traits. Calling
the tool creates a real widget instance in Python and renders the AFM module in the chat. Then:

- `model.get/set/on/off/save_changes/send` behave as in Jupyter. `save_changes()` runs your
  Python validators and observers, and any traits they change are sent back to the view.
- `experimental.invoke()` reaches `@anywidget.experimental.command` methods.
- The user's changes are mirrored into the model's context, and `anymcpapp_get_state` lets the
  model read an instance's state.
- Binary traits (`traitlets.Bytes`) and buffers work in both directions.

### Serverless: deploy your widgets to a free tier

To get a public HTTPS endpoint, which Claude.ai web/mobile and ChatGPT require, without running a server, scaffold a
project for a serverless platform. It includes that platform's own config / IaC, so deploying is
one login and one command:

```sh
npx anymcpapp scaffold cloudflare counter.widget.json   # or: aws, vercel, netlify, deno, gcp
cd anymcpapp-cloudflare && npm install
npx wrangler login && npm run deploy                     # → https://anymcpapp-counter.<you>.workers.dev/mcp
```

| target | platform | config / IaC | deploy | free tier |
|---|---|---|---|---|
| `cloudflare` | Cloudflare Workers | `wrangler.jsonc` | `npm run deploy` | 100k requests/day, no card |
| `aws` | AWS Lambda + Function URL | AWS SAM `template.yaml` + `samconfig.toml` | `npm run deploy` (SAM CLI) | 1M requests/month, always free |
| `vercel` | Vercel Functions | `vercel.json` + `api/mcp.js` | `npm run deploy` or import the repo | Hobby: 1M invocations/month |
| `netlify` | Netlify Functions | `netlify.toml` | `npm run deploy` or import the repo | 125k invocations/month |
| `deno` | Deno Deploy | `deno.json` | connect the repo at console.deno.com | 1M requests/month |
| `gcp` | Google Cloud Run functions | `gcloud functions deploy` script | `npm run deploy` (gcloud) | 2M invocations/month (billing account) |

Each project contains `widgets/` (manifests + sources), `src/widgets.generated.js` (the same widgets with
sources inlined, so the function needs no filesystem), the platform entry point, and a README
with deploy and connect steps. After editing `widgets/`, run `npm run widgets` to regenerate the
bundle, and `npm run local` to try it at http://127.0.0.1:3001/mcp. The server is stateless and
only echoes tool arguments as widget state, so the endpoint is safe to leave public. Anyone with
the URL can use your quota, though, so set a budget alert on AWS/GCP.

To write your own entry point, the library is platform-neutral (web `Request`/`Response`):

```ts
import { createAnyMcpApp } from "anymcpapp";
import runtimeJs from "anymcpapp/runtime-source";
import { toLambdaHandler, toNodeListener } from "anymcpapp/adapters"; // for Lambda / Node, Express

const app = createAnyMcpApp(
  [{ name: "counter", esm: { url: "https://cdn.jsdelivr.net/npm/some-pkg@1/dist/counter.js" } }],
  { runtimeJs },
);
export default { fetch: (request: Request) => app.fetch(request) };   // Workers, Deno, Bun
export const handler = toLambdaHandler(app.fetch);                    // AWS Lambda
```

`npx anymcpapp bundle widgets/ --out widgets.generated.js` writes the `WidgetDefinition[]` module
used above. The handler serves MCP at any path ending in `/mcp`, so it works under prefixes
such as `/api/mcp`.

## Repository layout

| path | what |
|---|---|
| `js/` | npm package `anymcpapp`: the view runtime (AnyModel over the MCP Apps bridge, AFM lifecycle, CSP-aware ESM loader), the stateless frontend-only MCP server, and the `npx anymcpapp` CLI. `pnpm run build` also copies the runtime into the Python package. |
| `python/` | PyPI package `anymcpapp`: the opt-in Python server (FastMCP) that hosts anywidget classes, and `anymcpapp export`. |
| `examples/` | example widgets (`demo_widgets.py`) and their frontend-only export (`exported/`). |
| `e2e/` | end-to-end tests: `run.py` (npx, static-site and Python servers + runtime in Chromium/Firefox/WebKit under Claude's and the spec's CSP) and `serverless/run.sh` (every scaffold target in its platform's local runtime). |
| `probe/` | the CSP probe MCP App used to measure host sandboxes (see `DESIGN.md` §6-7). |
| `DESIGN.md` | strategy, findings, and protocol notes. |

## Development

```sh
nvm use                                   # Node 24 (the CLI needs Node >= 20)
(cd js && pnpm install && pnpm run build && pnpm run test && pnpm run typecheck)
(cd python && uv run pytest)
NODE=$(nvm which 24) uv run -p 3.12 e2e/run.py   # needs the JS build
PATH="$(dirname "$(nvm which 24)"):$PATH" e2e/serverless/run.sh   # scaffold + run every serverless target locally
node js/scripts/check-endpoint.mjs https://<deployment>/mcp       # smoke-test a real deployment
```

## Citation

If you use **anymcpapp** in your work, please consider citing the following
publications:

Anywidget [JOSS paper](https://joss.theoj.org/papers/10.21105/joss.06939) describing
the overall project and vision:

```bibtex
@article{manz2024anywidget,
  title = {anywidget: reusable widgets for interactive analysis and visualization in computational notebooks},
  volume = {9},
  url = {https://doi.org/10.21105/joss.06939},
  doi = {10.21105/joss.06939
  number = {102},
  journal = {Journal of Open Source Software},
  author = {Manz, Trevor and Abdennur, Nezar and Gehlenborg, Nils},
  year = {2024},
  note = {Publisher: The Open Journal},
  pages = {6939},
}
```

Anywidget [SciPy paper](https://proceedings.scipy.org/articles/NRPV2311), detailing
the motivation and approach behind Jupyter Widget ecosystem compatibility:

```bibtex
@inproceedings{manz2024notebooks,
  title = {Any notebook served: authoring and sharing reusable interactive widgets},
  copyright = {https://creativecommons.org/licenses/by/4.0/},
  url = {https://doi.org/10.25080/NRPV2311},
  doi = {10.25080/NRPV2311},
  urldate = {2024-10-07},
  booktitle = {Proceedings of the 23rd {Python} in {Science} {Conference}},
  author = {Manz, Trevor and Gehlenborg, Nils and Abdennur, Nezar},
  month = jul,
  year = {2024},
}
```


## Related work
- https://github.com/keller-mark/anyhtmlwidget
