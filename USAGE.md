
## Usage

👷 Subject to change and to be moved into the README 🚧


Pick your **scenario** (how your MCP client will connect) and open its section. Each one gives
the command for each **starting point** (what you have): an ESM string, a URL to hosted ESM, a
Python script with a widget class, or an anymcpapp manifest.

- **stdio** works in clients that start local MCP servers: Claude Desktop, Claude Code, VS Code,
  Cursor. Each user runs the server on their own machine, so nobody hosts anything.
- **HTTP** gives you a URL to add as a remote ("custom") connector. Clients that only take URLs
  (Claude.ai web and mobile, ChatGPT) need it.
- **`npx` and serverless support widgets without Python:** all logic is in the ES module, and the
  server is stateless. It only echoes tool arguments as the widget's initial state, and state
  lives in the view. **To change a widget that's already displayed, the model calls the widget
  tool again, which displays a new copy** (see [Changing a displayed widget](#changing-a-displayed-widget)).
  Server-side state, which changes the widget in place, is opt-in (`--state`).
- **The Python server hosts real anywidget instances:** validators, observers and
  `@anywidget.experimental.command` run, and the model can change state server-side
  (`anymcpapp_set_state`). See [Frontend-only vs Python](#frontend-only-vs-python).

### Scenarios

<details>
<summary><b>stdio · <code>npx</code> (local, frontend-only widgets)</b></summary>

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
`--description`, `--author`, `--version`, `--icon icon.png`. Local sources are inlined; URLs stay URLs. To share the file with
other people, see [Portable `.mcpb` bundles](#portable-mcpb-bundles).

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
- To share the file with other people, see [Portable `.mcpb` bundles](#portable-mcpb-bundles).

</details>

<details>
<summary><b>HTTP · serverless (frontend-only widgets, targeting serverless platforms with free tiers)</b></summary>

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
try it at http://127.0.0.1:3001/mcp. By default the endpoint is stateless and only echoes tool
arguments, so it's safe to leave public. Anyone with the URL can use your quota, though, so set a
budget alert on AWS and GCP.

**Opt-in server-side state on serverless.** Pass `state` in `src/app.js` to let the model change
displayed widgets in place (see [Changing a displayed widget](#changing-a-displayed-widget)).
`memoryStore()` keeps state in each function instance's own memory. A view that reaches an
instance that doesn't know it restores itself there, so the user's changes are never lost. But the
model's `anymcpapp_set_state` fails with "unknown widget instance" when it lands on an instance
that never saw the widget. Platforms that reuse a warm instance (Lambda, Cloudflare, Vercel, Cloud
Run, Deno Deploy at low traffic) mostly work; `netlify dev` runs every call in a fresh context, so
there it never does. For reliable set_state, pass a shared store:

```ts
import { createAnyMcpApp, keyValueStore } from "anymcpapp";
import { env } from "cloudflare:workers";

// Cloudflare KV fits directly (bind a namespace as ANYMCPAPP_STATE in wrangler.jsonc).
const app = createAnyMcpApp(widgets, { runtimeJs, state: keyValueStore(env.ANYMCPAPP_STATE) });
// Anything else: wrap it as { get(key) -> string | null, put(key, value, { expirationTtl }) }.
```

**Who can reach stored state.** Every record is scoped to the caller that displayed the widget.
A caller in another scope gets "unknown widget instance", even with the id, and its `restore`
lands in its own scope:
- stdio: the connection (one client process).
- HTTP with auth: the token's client id and subject (`authInfo.clientId`, `authInfo.extra.sub`).
- Anonymous HTTP: one shared scope. HTTP MCP is per-request with no session, so the random
  128-bit instance id (shown only to that conversation's model and view) is the only boundary.
- Your own rule: `createAnyMcpApp(widgets, { scope: (ctx) => ... })`, e.g. a user id from a header
  your platform's auth sets.

Store keys are `<hash of scope>:<instance id>`, so one shared store can serve every user.

Costs of opting in: each user change writes the store once, and each visible widget calls the
endpoint every 2-30 s (see `syncIntervalMs`). Check that against your store's free-tier limits (Cloudflare KV Free: 1,000
writes/day).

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
- For a Node server on your own machine or VM, use `npx anymcpapp --http --port 3001 <WIDGET>`
  (add `--state` for in-place changes; one process, so the in-memory store just works).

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

### Portable `.mcpb` bundles

**Yes, a `.mcpb` is portable.** One file works for any user, on macOS, Windows and Linux, as long as
everything it needs is either inside the bundle or published online. `mcpb/build.py` copies local
files in and writes no paths from your machine into it: the manifest uses `${__dirname}`, and the
servers find their files relative to themselves.

What each kind contains and what it fetches:

| | In the bundle | Fetched when installed | Fetched when a widget is shown |
|---|---|---|---|
| `node` | The server (pure JS, one file) and every local ESM/CSS file, inlined | nothing (Claude Desktop's built-in Node.js runs it) | URL and `npm:` sources, and any `https://` imports inside the ESM |
| `python` | anymcpapp, local ESM/CSS, `script.py:Class` scripts, `--include` files | Python and the `pyproject.toml` dependencies (anymcpapp's plus `--with`), by uv for the user's platform | same as `node` |

So a bundle breaks on someone else's machine only if it points at something that exists only on
yours. To define a portable bundle:

- **Make widget ESM self-contained, or import from a CDN.** Local ESM is loaded from a `blob:` URL,
  so its relative imports (`./helpers.js`) and bare imports (`d3`) don't resolve, in a bundle or
  anywhere else. Pre-bundle the module into one file (`esbuild widget.js --bundle --format=esm`),
  or import absolute URLs (`import * as d3 from "https://esm.sh/d3@7"`). esm.sh, jsDelivr and unpkg
  are allowed by default. Other origins that local ESM imports from are added to the CSP
  automatically. Declare anything else in the manifest's `csp`, such as origins imported by
  URL-hosted ESM or targets of `fetch`.
- **Reference published code, not local paths.** Use `npm:pkg@1.2.3/dist/widget.js`, a CDN URL, or
  your own hosted URL instead of a file only you have. For `--with`, use a PyPI name
  (`--with numpy`) or a URL (`--with "my-pkg @ git+https://github.com/you/my-pkg@v1.0"`), never
  `./my-pkg`, `-e ...` or `file://...`: `build.py` warns about these, since they aren't in the
  bundle. A `package.module:Class` widget needs its package on PyPI or a git host, added with
  `--with`; otherwise reference the script as `script.py:Class` so it's copied in.
- **Bundle what scripts read.** Add the modules and data files a `script.py:Class` uses with
  `--include` (they're placed next to the script), and open data relative to the script
  (`Path(__file__).parent / "data.csv"`), not by absolute path or relative to the working
  directory.
- **Pin versions** (`npm:pkg@1.2.3/...`, `esm.sh/d3@7.9.0`, `--with numpy==2.1.3`). URL sources
  and dependencies are fetched by each user, not frozen into the bundle, so unpinned ones can
  change after you build it. To freeze a remote widget's code, download it and build from the
  local file instead, which inlines it.
- **Python dependencies must install on every platform.** uv picks wheels for the user's OS when
  the bundle is installed, so compiled packages work if they publish wheels for it (most popular
  ones do).

Users need a network connection to install a `python` bundle and to show widgets whose code comes
from URLs. A `node` bundle built only from local files works offline. To check a bundle,
unzip it in an empty directory on another machine, or in a clean directory on yours, and run the
`mcp_config` command from `manifest.json` with `${__dirname}` replaced by that directory.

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
- `model.get/set/on/save_changes` work, with state living in the view. The view makes no server
  calls.
- `model.send()` is a no-op and `experimental.invoke()` rejects.
- The server you run is none (local `npx`) or a stateless function (serverless).
- Changing a displayed widget re-renders it (a new copy), unless you opt in to server-side state
  (`--state`). Then `save_changes` also sends changes to the server, which stores them (no code
  runs there), `model.send()` reaches it but nothing answers, and binary values are stored as
  base64 (shown to the model as `<binary>`).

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
- **Reading and changing the live widget:** see [Changing a displayed widget](#changing-a-displayed-widget).
### Changing a displayed widget

How the model changes a widget that's already in the chat depends on the server and the host:

| Server | Host lists app-provided tools | Host doesn't (e.g. Claude, 2026-12) |
|---|---|---|
| npx / serverless (default, stateless) | in place: `<widget>_set_state` | **re-render**: the model calls the widget tool again with the full state |
| npx / serverless with `--state` / `state` | in place | in place: `anymcpapp_set_state`, views poll |
| Python | in place | in place: `anymcpapp_set_state`, views poll |

**Default npx behavior: re-render to update.** The npx server keeps no state, so a later tool call
can't reach a view that's already displayed (MCP Apps delivers a tool result only to the view that
call creates). The widget tool's description tells the model so: to change a displayed widget, call
the tool again with the complete desired state. The chat then shows a new copy with that state,
and the earlier copy keeps its old state. The model still sees the user's changes without any
server: the view pushes them into its context (`ui/update-model-context`), so it can carry them
into the new copy's arguments.

This keeps the server stateless and free of polling: nothing is stored, the view makes no server
calls, and a serverless deployment only runs when the model calls a tool.

**Opting in to in-place changes** (`npx anymcpapp --state ...`, or
`createAnyMcpApp(widgets, { state: memoryStore() | keyValueStore(kv) })`):
- The server also offers `anymcpapp_get_state` / `anymcpapp_set_state`. The model passes the
  instance id from the widget tool's result and only the keys to change.
- The view sends the user's changes to the server and polls it for the model's (every 2 s while
  visible, backing off to 30 s). It updates within seconds.
- Costs: one store write per user change, plus a request per poll. On serverless, mind free-tier
  limits and use a shared store (see the serverless scenario).
- Stored state is scoped to the connection or user that displayed the widget (same section).

**App-provided tools** (`<widget>_get_state` / `<widget>_set_state`, served by the view itself)
change the widget in place with no server state or polling, on hosts that implement this part of
the MCP Apps draft. The model is told to use them "if your client lists them".

- `<widget>_set_state` takes only the keys to change and checks them against the schema
  (unknown keys, types, enums). It applies them like one Jupyter update message and returns the
  resulting state.
- App-provided tools come from the MCP Apps draft spec. Hosts don't advertise support, so the
  model is told to use them "if your client lists them".
