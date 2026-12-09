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

Pick your **scenario** (how your MCP client will connect) and open its section. Each one gives
the command for each **starting point** (what you have): an ESM string, a URL to hosted ESM, a
Python script with a widget class, or an anymcpapp manifest.

- **stdio** works in clients that start local MCP servers: Claude Desktop, Claude Code, VS Code,
  Cursor. Each user runs the server on their own machine, so nobody hosts anything.
- **HTTP** gives you a URL to add as a remote ("custom") connector. Clients that only take URLs
  (Claude.ai web and mobile, ChatGPT) need it.
- **`npx` and serverless are frontend-only:** a stateless server that only echoes tool arguments
  as the widget's initial state, with all logic in the ES module.
- **The Python server hosts real anywidget instances:** validators, observers and
  `@anywidget.experimental.command` run, and the model can change state server-side
  (`anymcpapp_set_state`). See [Frontend-only vs Python](#frontend-only-vs-python).

> **Not published yet:** neither `anymcpapp` package is on npm or PyPI. From a checkout, use
> `node js/dist/cli.js` in place of `npx anymcpapp`, and `uv run --project python anymcpapp` in
> place of `uvx anymcpapp` (see [`dev-docs/README.md`](dev-docs/README.md#development)).

### Scenarios

<details>
<summary><b>stdio · <code>npx</code> (local, frontend-only)</b></summary>

**From an [ESM string](#an-esm-string)** (saved as `widget.js`):

```sh
npx -y anymcpapp ./widget.js
```

**From a [URL to hosted ESM](#a-url-to-hosted-esm):**

```sh
npx -y anymcpapp https://you.github.io/my-widget/widget.js
```

**From a [Python script with a widget class](#a-python-script-with-a-widget-class):**

```sh
uvx anymcpapp export my_widgets.py:Counter --out widgets   # Python behaviour is dropped (it warns)
npx -y anymcpapp ./widgets
```

**From an [anymcpapp manifest](#an-anymcpapp-manifest):**

```sh
npx -y anymcpapp counter.widget.json
```

**Client setup.** The user's MCP client starts `npx anymcpapp` itself:

```jsonc
// Claude Desktop (claude_desktop_config.json), Cursor (.cursor/mcp.json)
{ "mcpServers": { "my-widgets": { "command": "npx", "args": ["-y", "anymcpapp", "/abs/path/counter.widget.json"] } } }
```

```sh
claude mcp add my-widgets -- npx -y anymcpapp /abs/path/counter.widget.json     # Claude Code
```

- VS Code (`.vscode/mcp.json`): `{"servers": {"my-widgets": {"type": "stdio", "command": "npx",
  "args": ["-y", "anymcpapp", "/abs/path/counter.widget.json"]}}}`.
- Use absolute paths, because clients start servers in an arbitrary directory. Or use URLs
  (`https://you.github.io/repo/widgets.json`), which work for every user unchanged.
- Needs Node.js 20 or newer.

**One-click install (`.mcpb`).** Package the widgets as an [MCP Bundle](https://github.com/anthropics/mcpb)
that users double-click (or drag into Claude Desktop → Settings → Extensions). No config editing,
and nothing to install: the frontend-only server is bundled into one file, and Claude Desktop runs it
with its built-in Node.js. From a clone of this repository, after building `js/`:

```sh
uv run mcpb/build.py node ./widget.js                                   # ESM string, saved as a file
uv run mcpb/build.py node https://you.github.io/my-widget/widget.js     # hosted ESM
uvx anymcpapp export my_widgets.py:Counter --out widgets                # Python class (behaviour dropped)
uv run mcpb/build.py node ./widgets
uv run mcpb/build.py node counter.widget.json                           # manifest
```

This writes `anymcpapp-<widget>.mcpb`. Options: `--out FILE`, `--name`, `--display-name`,
`--description`, `--author`, `--version`, `--icon icon.png`. Local sources are inlined; URLs stay URLs.

</details>

<details>
<summary><b>stdio · Python (local)</b></summary>

**From an [ESM string](#an-esm-string)** (saved as `widget.js`):

```sh
uvx anymcpapp --stdio ./widget.js
```

**From a [URL to hosted ESM](#a-url-to-hosted-esm):**

```sh
uvx anymcpapp --stdio https://you.github.io/my-widget/widget.js
```

**From a [Python script with a widget class](#a-python-script-with-a-widget-class):**

```sh
uvx anymcpapp --stdio my_widgets.py:Counter
```

**From an [anymcpapp manifest](#an-anymcpapp-manifest):**

```sh
uvx anymcpapp --stdio counter.widget.json
```

**Client setup.** The same, with `uvx` (from [uv](https://docs.astral.sh/uv/)) and `--stdio`:

```jsonc
{ "mcpServers": { "my-widgets": {
    "command": "uvx",
    "args": ["--with", "numpy", "anymcpapp", "--stdio", "/abs/path/my_widgets.py:Counter"] } } }
```

```sh
claude mcp add my-widgets -- uvx anymcpapp --stdio /abs/path/my_widgets.py:Counter   # Claude Code
```

The Python server runs on the user's machine and keeps each displayed widget's state in memory
for the session.

**One-click install (`.mcpb`).** The Python server as an [MCP Bundle](https://github.com/anthropics/mcpb)
of type `uv`. Claude Desktop installs Python and the bundle's dependencies with uv, so users
don't. anymcpapp is vendored into the bundle. From a clone of this repository, after building `js/`:

```sh
uv run mcpb/build.py python ./widget.js
uv run mcpb/build.py python https://you.github.io/my-widget/widget.js
uv run mcpb/build.py python my_widgets.py:Counter --with numpy --include helpers.py
uv run mcpb/build.py python counter.widget.json
```

- `--with PKG` adds a dependency (repeatable), such as a package your widget imports or the package
  that provides a `package.module:Class` widget.
- `--include PATH` bundles extra files or directories next to the script, such as modules it imports.
- `uv`-type bundles are experimental in MCPB (manifest 0.4), so check that your Claude Desktop
  version installs them.

</details>

<details>
<summary><b>HTTP · serverless (frontend-only, free tier)</b></summary>

**From an [ESM string](#an-esm-string)** (saved as `widget.js`):

```sh
uv run serverless/scaffold.py <target> ./widget.js
```

**From a [URL to hosted ESM](#a-url-to-hosted-esm):**

```sh
uv run serverless/scaffold.py <target> https://you.github.io/my-widget/widget.js
```

**From a [Python script with a widget class](#a-python-script-with-a-widget-class):**

```sh
uvx anymcpapp export my_widgets.py:Counter --out widgets   # Python behaviour is dropped (it warns)
uv run serverless/scaffold.py <target> ./widgets
```

**From an [anymcpapp manifest](#an-anymcpapp-manifest):**

```sh
uv run serverless/scaffold.py <target> counter.widget.json
```

**Deploying.** A public HTTPS endpoint on a free tier, with nothing for you to maintain. `serverless/scaffold.py`
writes a project with the platform's own config / IaC, so deploying takes one login and one
command. It is a small [uv](https://docs.astral.sh/uv/) script (run it from a clone of this
repository) that renders the Jinja templates in [`serverless/templates/`](serverless/templates):

```sh
uv run serverless/scaffold.py cloudflare counter.widget.json   # or: aws, vercel, netlify, deno, gcp
cd anymcpapp-cloudflare && npm install && npm run widgets
npx wrangler login && npm run deploy                            # → https://anymcpapp-counter.<you>.workers.dev/mcp
```

Options: `--out DIR` (default `anymcpapp-<target>`), `--name NAME` (default
`anymcpapp-<first widget>`), `--anymcpapp SPEC` (npm version of the dependency), `--force`.
To change what gets generated, or to add a platform, edit or add a directory of `*.jinja` files
under `serverless/templates/`. Each file renders to the same path minus `.jinja`, and
`_common/` holds the files every target shares.

Then add the printed URL as a custom connector (Claude: Settings → Connectors → Add custom connector).

Targets:
- `cloudflare`: Cloudflare Workers (`wrangler.jsonc`). Deploy with `npm run deploy`. Free tier:
  100k requests/day, no card.
- `aws`: AWS Lambda + Function URL (AWS SAM `template.yaml` + `samconfig.toml`). Deploy with
  `npm run deploy` (needs the SAM CLI). Free tier: 1M requests/month, always free.
- `vercel`: Vercel Functions (`vercel.json` + `api/mcp.js`). Deploy with `npm run deploy` or by
  importing the repo. Free tier: Hobby, 1M invocations/month.
- `netlify`: Netlify Functions (`netlify.toml`). Deploy with `npm run deploy` or by importing the
  repo. Free tier: 125k invocations/month.
- `deno`: Deno Deploy (`deno.json`). Deploy by connecting the repo at console.deno.com. Free tier:
  1M requests/month.
- `gcp`: Google Cloud Run functions (a `gcloud functions deploy` script). Deploy with
  `npm run deploy` (needs gcloud). Free tier: 2M invocations/month (billing account required).

Each project contains:
- `widgets/` (manifests + sources);
- `src/widgets.generated.js` (the same widgets with sources inlined by `npm run widgets`, so the
  function needs no filesystem);
- the platform entry point;
- a README with deploy and connect steps.

After editing `widgets/`, run `npm run widgets` to regenerate the bundle, and `npm run local` to
try it at http://127.0.0.1:3001/mcp. The endpoint is stateless and only echoes tool arguments,
so it's safe to leave public. Anyone with the URL can use your quota, though, so set a budget
alert on AWS and GCP.

To write your own entry point, the library is platform-neutral (web `Request`/`Response`):

```ts
import { createAnyMcpApp } from "anymcpapp";
import runtimeJs from "anymcpapp/runtime-source";
import { toLambdaHandler, toNodeListener } from "anymcpapp/adapters"; // for Lambda / Node, Express

const app = createAnyMcpApp(
  [
    { name: "counter", esm: { url: "https://cdn.jsdelivr.net/npm/some-pkg@1/dist/counter.js" } },
    { name: "inline", esm: { text: "export default { render({ el }) { el.textContent = 'hi'; } };" } },
  ],
  { runtimeJs },
);
export default { fetch: (request: Request) => app.fetch(request) };   // Workers, Deno, Bun
export const handler = toLambdaHandler(app.fetch);                    // AWS Lambda
```

- `npx anymcpapp bundle widgets/ --out widgets.generated.js` writes the `WidgetDefinition[]`
  module that scaffolded projects use (`npm run widgets`).
- The handler serves MCP at any path ending in `/mcp`, so it also works under a prefix such as
  `/api/mcp`.
- For a stateless Node server on your own machine or VM, use `npx anymcpapp --http --port 3001 <WIDGET>`.

</details>

<details>
<summary><b>HTTP · Python server (your infrastructure)</b></summary>

**From an [ESM string](#an-esm-string)** (saved as `widget.js`):

```sh
uvx anymcpapp ./widget.js --host 0.0.0.0 --port 3001 --public-url https://widgets.example.org
```

**From a [URL to hosted ESM](#a-url-to-hosted-esm):**

```sh
uvx anymcpapp https://you.github.io/my-widget/widget.js --host 0.0.0.0 --public-url https://widgets.example.org
```

**From a [Python script with a widget class](#a-python-script-with-a-widget-class):**

```sh
uvx anymcpapp my_widgets.py:Counter --host 0.0.0.0 --public-url https://widgets.example.org
```

**From an [anymcpapp manifest](#an-anymcpapp-manifest):**

```sh
uvx anymcpapp counter.widget.json --host 0.0.0.0 --public-url https://widgets.example.org
```

**Running it.** The Python server from the stdio scenario, over Streamable HTTP at `/mcp`. Where and how it runs is up to you
(a VM, a container platform, behind your reverse proxy, a tunnel):

```sh
uvx anymcpapp my_widgets.py:Counter --host 0.0.0.0 --port 3001 --public-url https://widgets.example.org
```

or from Python:

```python
from anymcpapp import AnyMcpApp
app = AnyMcpApp("my widgets", host="0.0.0.0", port=3001, public_url="https://widgets.example.org")
app.add_widget(Counter, model_context=True, csp={"connectDomains": ["https://data.example.org"]})
app.run()            # or mount app.streamable_http_app() (Starlette) in your own ASGI server
```

Things to decide:
- **`--public-url`**: the URL clients reach. It allows that host through DNS-rebinding
  protection, and it serves widget ESM/CSS from `<public-url>/anymcpapp/assets/` instead of
  inlining them into every tool result. `HOST`, `PORT` and `PUBLIC_URL` environment variables
  work too.
- **TLS and auth**: terminate TLS at your proxy or platform. The server has no authentication
  of its own; anyone who can reach `/mcp` can create widget instances and run their Python.
- **State**:
  - Widget instances live in process memory (LRU, `max_instances`, default 512).
  - Run one process, or route a session's requests to the same one.
  - After a restart or on another replica, a view restores its instance from its own state the
    next time it talks to the server.
  - The model's `anymcpapp_get_state` / `anymcpapp_set_state` need the original process.
- **Load**: a displayed widget polls `/mcp` while it's visible, every 2 s backing off to 30 s,
  to pick up state the model changed. Turn this off with `AnyMcpApp(sync_interval_ms=0)`.

</details>

### Starting points

#### An ESM string

Any module following the [AFM spec](https://anywidget.dev/en/afm/) (`export default { render }`
or `{ initialize, render }`). The CLIs take files, not strings (in stdio mode, stdin is the MCP
channel), so save it first:

```sh
cat > widget.js <<'JS'
export default {
  render({ model, el }) {
    const btn = document.createElement("button");
    const update = () => (btn.textContent = `${model.get("label") ?? "clicks"}: ${model.get("count") ?? 0}`);
    btn.onclick = () => { model.set("count", (model.get("count") ?? 0) + 1); model.save_changes(); };
    model.on("change:count", update);
    update();
    el.appendChild(btn);
  },
};
JS
```

A bare ESM file becomes a tool named after the file (`widget`). The frontend-only server accepts any
object as its initial state. The Python server only knows state keys that are declared, so it starts
with none. To name the tool, describe it, and declare its state keys (types, defaults, descriptions)
for the model, wrap the file in a [manifest](#an-anymcpapp-manifest).

In code, pass the string directly:
- JS: `createAnyMcpApp([{ name: "widget", esm: { text: ESM } }], { runtimeJs })` (see
  [serverless](#http--serverless)).
- Python: `class Widget(anywidget.AnyWidget): _esm = ESM` (see
  [Python script](#a-python-script-with-a-widget-class)).

#### A URL to hosted ESM

Any CDN, GitHub Pages, S3/R2, or your own site:

```sh
https://you.github.io/my-widget/widget.js
https://cdn.jsdelivr.net/npm/some-pkg@1.2.3/dist/widget.js
npm:some-pkg@1.2.3/dist/widget.js          # shorthand for the jsDelivr URL
```

The widget's view imports the module straight from that URL. The host must send CORS headers
(CDNs and GitHub Pages do; on S3/R2, allow `GET` from `*`). Its origin is added to the widget's
CSP automatically. As with a string, wrap the URL in a manifest (`"esm": "https://…"`) to declare
state keys.

To publish your own widgets as static files (plus a `widgets.json` index and a landing page with
copy-paste client config):

```sh
npx anymcpapp static --out docs counter.widget.json chart.widget.json
git add docs && git commit -m "Publish widgets" && git push   # GitHub: Settings → Pages → main, /docs
```

Users then point any command above at `https://you.github.io/repo/widgets.json`. Updates
you push reach them without any action on their part. Nothing runs on your side.

#### A Python script with a widget class

An unmodified [anywidget](https://anywidget.dev) class, referenced as `path/to/script.py:ClassName`
(or `package.module:ClassName` for an installed package):

```python
# my_widgets.py
import anywidget, traitlets

class Counter(anywidget.AnyWidget):
    """A button that counts clicks."""
    _esm = """
    export default {
      render({ model, el }) {
        const btn = document.createElement("button");
        btn.textContent = `count is ${model.get("count")}`;
        btn.onclick = () => { model.set("count", model.get("count") + 1); model.save_changes(); };
        model.on("change:count", () => { btn.textContent = `count is ${model.get("count")}`; });
        el.appendChild(btn);
      },
    };
    """
    count = traitlets.Int(0, help="Starting count").tag(sync=True)

    @traitlets.validate("count")
    def _cap(self, proposal):
        return min(proposal["value"], 100)
```

- The public sync traits become the tool's parameters and the state the model can read and set.
  The class docstring becomes the tool description.
- Add the script's dependencies with `uvx --with numpy --with pandas anymcpapp …`, or
  `--with-editable .` for a local package.
- **Python server:** use the class as-is; everything runs.
- **Frontend-only (`npx`, serverless):** `export` it first. That writes the ESM, CSS, and a
  manifest whose schema is generated from the traits. `export` warns about anything that can't
  run without Python (`@validate`, `@observe`, `@command`, binary traits). In this example the
  cap at 100 would be lost.

#### An anymcpapp manifest

A JSON file that names the tool, points at the ESM/CSS (a path relative to the manifest, a URL,
or an `npm:` specifier), and declares the state as a JSON Schema. The tool arguments become the
initial state, and the model is told each key's type, default and description:

```json
{
  "name": "counter",
  "description": "A button that counts clicks.",
  "esm": "./counter.js",
  "css": "./counter.css",
  "inputSchema": {
    "type": "object",
    "properties": {
      "count": { "type": "integer", "default": 0, "description": "Starting count" },
      "label": { "type": "string", "default": "clicks", "description": "Button label" }
    },
    "additionalProperties": false
  },
  "initialState": { "_internal": "state that is not a tool argument" },
  "csp": { "connectDomains": ["https://data.example.org"] },
  "modelContext": true
}
```

Every command accepts:
- a manifest path or URL;
- a directory (every `*.widget.json` inside);
- an index (`{"widgets": ["./a.widget.json", "./b.widget.json"]}`), which `static` writes.

`csp` adds domains the widget fetches from or embeds. `modelContext: false` stops mirroring the
user's changes into the model's context.

### Frontend-only vs Python

**Frontend-only** (`npx`, serverless):
- Widget logic lives only in the ES module.
- `model.get/set/on/save_changes` work, with state living in the view.
- `model.send()` is a no-op and `experimental.invoke()` rejects.
- No binary traits or buffers.
- The server you run is none (local `npx`) or stateless (serverless).

**Python server:**
- Widget logic lives in the ES module plus the Python class.
- `model.get/set/on/save_changes` work. `save_changes` runs validators and observers, and their
  changes flow back to the view.
- `model.send()` and `experimental.invoke()` work (`@anywidget.experimental.command`).
- Binary traits and buffers work in both directions.
- The server is stateful: run locally with `uvx`, or on your own infrastructure.

**What the model knows about state.** Every widget tool's description lists each state key
(type, default, description) and how to read and change it after the widget is displayed:
- **Setting initial state:** widget tool arguments (both).
- **The user's changes:** pushed into the model's context (both).
- **Reading and changing the live widget:**
  - Frontend-only: `<widget>_get_state` / `<widget>_set_state`, tools provided by the view. They
    need a host that supports app-provided tools. Otherwise the model calls the widget tool again
    with the full state, which shows a new copy.
  - Python server: `anymcpapp_get_state` / `anymcpapp_set_state`. Validators and observers run,
    and the view syncs within seconds. The view's own tools work too.
- `<widget>_set_state` takes only the keys to change and checks them against the schema
  (unknown keys, types, enums). It applies them like one Jupyter update message and returns the
  resulting state.
- App-provided tools come from the MCP Apps draft spec. Hosts don't advertise support, so the
  model is told to use them "if your client lists them".


- `<widget>_set_state` takes only the keys to change and checks them against the schema
  (unknown keys, types, enums). It applies them like one Jupyter update message and returns the
  resulting state.
- App-provided tools come from the MCP Apps draft spec. Hosts don't advertise support, so the
  model is told to use them "if your client lists them".

## Development

See [`dev-docs/README.md`](dev-docs/README.md) for the repository layout, how to build and test,
and how to publish to npm and PyPI. Design notes are in [`dev-docs/DESIGN.md`](dev-docs/DESIGN.md).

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
