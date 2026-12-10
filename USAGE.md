
## Usage

👷 Subject to change and to be moved into the README 🚧


Pick your **scenario** (how your MCP client will connect) and open its section. Each one gives
the command for each **starting point** (what you have): an ESM string, a URL to hosted ESM, a
Python script with a widget class, or an anymcpapp manifest.

The commands use the widgets in [`examples/`](examples) and run from the root of a clone of this
repository: the click counter in [`examples/counter/`](examples/counter) (`Clicker` and `Counter`
in `demo_widgets.py`, and their exports in `exported/`) and the bar chart from
[`examples/bar-chart/`](examples/bar-chart), published to npm and PyPI as
`anymcpapp-example-bar-chart` 0.1.0. Swap in your own files. For a walkthrough from your own
anywidget package to a deployed MCP App, see [`examples/`](examples).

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

**From an [ESM string](#an-esm-string)** (saved as a file):

```sh
npx -y anymcpapp examples/counter/exported/clicker.js
```

**From a [URL to hosted ESM](#a-url-to-hosted-esm):**

```sh
npx -y anymcpapp https://cdn.jsdelivr.net/npm/anymcpapp-example-bar-chart@0.1.0/bar_chart.js
```

**From a [Python script with a widget class](#a-python-script-with-a-widget-class):**

```sh
uvx anymcpapp export examples/counter/demo_widgets.py:Counter --out widgets   # Python behaviour is dropped (it warns)
npx -y anymcpapp ./widgets
```

**From an [anymcpapp manifest](#an-anymcpapp-manifest):**

```sh
npx -y anymcpapp examples/counter/exported/clicker.widget.json
```

**Client setup.** The user's MCP client starts `npx anymcpapp` itself:

```jsonc
// Claude Desktop (claude_desktop_config.json), Cursor (.cursor/mcp.json)
{ "mcpServers": { "my-widgets": { "command": "npx", "args": ["-y", "anymcpapp", "/abs/path/to/anymcpapp/examples/counter/exported/clicker.widget.json"] } } }
```

```sh
claude mcp add my-widgets -- npx -y anymcpapp /abs/path/to/anymcpapp/examples/counter/exported/clicker.widget.json     # Claude Code
```

- VS Code (`.vscode/mcp.json`): `{"servers": {"my-widgets": {"type": "stdio", "command": "npx",
  "args": ["-y", "anymcpapp", "/abs/path/to/anymcpapp/examples/counter/exported/clicker.widget.json"]}}}`.
- Use absolute paths, because clients start servers in an arbitrary directory. Or use URLs
  (`https://you.github.io/repo/widgets.json`), which work for every user unchanged.
- Needs Node.js 20 or newer.

**One-click install (`.mcpb`).** Package the widgets as an [MCP Bundle](https://github.com/anthropics/mcpb)
that users double-click (or drag into Claude Desktop → Settings → Extensions). No config editing,
and nothing to install: the frontend-only server is bundled into one file, and Claude Desktop runs it
with its built-in Node.js. `npx anymcpapp mcpb` runs the
[`@anymcpapp/mcpb`](js/packages/mcpb) package; the Python package has the same command
(`uvx anymcpapp mcpb ...`, which needs Node.js and npm for `node` bundles):

```sh
npx anymcpapp mcpb node examples/counter/exported/clicker.js             # ESM string, saved as a file
npx anymcpapp mcpb node https://cdn.jsdelivr.net/npm/anymcpapp-example-bar-chart@0.1.0/bar_chart.js   # hosted ESM
uvx anymcpapp export examples/counter/demo_widgets.py:Counter --out widgets   # Python class (behaviour dropped)
npx anymcpapp mcpb node ./widgets
npx anymcpapp mcpb node examples/counter/exported/clicker.widget.json     # manifest
```

This writes `anymcpapp-<widget>.mcpb`. Options: `--out FILE`, `--name`, `--display-name`,
`--description`, `--author`, `--version`, `--icon icon.png`. Local sources are inlined; URLs stay URLs. To share the file with
other people, see [Portable `.mcpb` bundles](#portable-mcpb-bundles).

**State, sync and proxy options.** `npx anymcpapp` and `anymcpapp mcpb node` take the same opt-ins
as `anymcpapp scaffold` (see [State and sync options](#state-and-sync-options)):

```sh
npx -y anymcpapp --local-state examples/counter/exported/clicker.widget.json   # browser-local state
npx -y anymcpapp --state examples/counter/exported/clicker.widget.json         # server-side state, views poll
npx -y anymcpapp --push examples/counter/exported/clicker.widget.json          # server-side state, WebSocket push
npx anymcpapp mcpb node examples/counter/exported/clicker.widget.json --local-state --out counter-local.mcpb
npx anymcpapp mcpb node examples/counter/exported/clicker.widget.json --push --proxy
```

Over stdio, `--push` opens a second listener, for push sockets only, on 127.0.0.1 at a free port.
Views connect to `ws://127.0.0.1:<port>/anymcpapp/push/<channel>` (the widget's CSP allows it), and
poll while they can't. The listener doesn't keep the process alive once the client goes away.
`--allow-shared-state` isn't needed over stdio, where each connection has its own scope.

</details>

<details>
<summary><b>stdio · Python (local)</b></summary>

**From an [ESM string](#an-esm-string)** (saved as a file):

```sh
uvx anymcpapp --stdio examples/counter/exported/clicker.js
```

**From a [URL to hosted ESM](#a-url-to-hosted-esm):**

```sh
uvx anymcpapp --stdio https://cdn.jsdelivr.net/npm/anymcpapp-example-bar-chart@0.1.0/bar_chart.js
```

**From a [Python script with a widget class](#a-python-script-with-a-widget-class):**

```sh
uvx anymcpapp --stdio examples/counter/demo_widgets.py:Counter
```

**From an [anymcpapp manifest](#an-anymcpapp-manifest):**

```sh
uvx anymcpapp --stdio examples/counter/exported/clicker.widget.json
```

**Client setup.** The same, with `uvx` (from [uv](https://docs.astral.sh/uv/)) and `--stdio`:

```jsonc
{ "mcpServers": { "my-widgets": {
    "command": "uvx",
    "args": ["anymcpapp", "--stdio", "/abs/path/to/anymcpapp/examples/counter/demo_widgets.py:Counter"] } } }
```

```sh
claude mcp add my-widgets -- uvx anymcpapp --stdio /abs/path/to/anymcpapp/examples/counter/demo_widgets.py:Counter   # Claude Code
```

The Python server runs on the user's machine and keeps each displayed widget's state in memory
for the session. Views poll it for the model's changes (`--sync-interval MS`, default 2000; 0:
never). With `--push`, they hold a WebSocket to it instead, on 127.0.0.1 at a free port (or at
`--public-url`), and poll only while it is down:

```sh
uvx anymcpapp --stdio --push examples/counter/demo_widgets.py:Counter
```

**One-click install (`.mcpb`).** The Python server as an [MCP Bundle](https://github.com/anthropics/mcpb)
of type `uv`. Claude Desktop installs Python and the bundle's dependencies with uv, so users
don't. With `uvx anymcpapp mcpb`, the anymcpapp it runs is vendored into the bundle; with
`npx anymcpapp mcpb python`, the bundle depends on the matching anymcpapp release on PyPI instead.
`--anymcpapp REQUIREMENT` picks another (e.g. `anymcpapp==0.2.0` or a `git+https://` URL):

```sh
uvx anymcpapp mcpb python examples/counter/exported/clicker.js
uvx anymcpapp mcpb python https://cdn.jsdelivr.net/npm/anymcpapp-example-bar-chart@0.1.0/bar_chart.js
uvx anymcpapp mcpb python examples/counter/demo_widgets.py:Counter
uvx anymcpapp mcpb python anymcpapp_example_bar_chart:BarChart --with anymcpapp-example-bar-chart==0.1.0
uvx anymcpapp mcpb python examples/counter/exported/clicker.widget.json
```

- `--with PKG` adds a dependency (repeatable), such as a package your widget imports or the package
  that provides a `package.module:Class` widget.
- `--include PATH` bundles extra files or directories, such as modules a script imports. They are
  importable, so `--include src/my_widgets` bundles a local package for a `my_widgets:MyWidget`
  widget without publishing it.
- `--push` and `--sync-interval MS` are passed to the bundled server. `--local-state` and `--proxy`
  are for `node` bundles only. The Python server always keeps state, and widgets fetch through an
  `@anywidget.experimental.command`.
- `uv`-type bundles are experimental in MCPB (manifest 0.4), so check that your Claude Desktop
  version installs them.
- To share the file with other people, see [Portable `.mcpb` bundles](#portable-mcpb-bundles).

</details>

<details>
<summary><b>HTTP · serverless (frontend-only widgets, targeting serverless platforms with free tiers)</b></summary>

**From an [ESM string](#an-esm-string)** (saved as a file):

```sh
npx anymcpapp scaffold <target> examples/counter/exported/clicker.js
```

**From a [URL to hosted ESM](#a-url-to-hosted-esm):**

```sh
npx anymcpapp scaffold <target> https://cdn.jsdelivr.net/npm/anymcpapp-example-bar-chart@0.1.0/bar_chart.js
```

**From a [Python script with a widget class](#a-python-script-with-a-widget-class):**

```sh
uvx anymcpapp export examples/counter/demo_widgets.py:Counter --out widgets   # Python behaviour is dropped (it warns)
npx anymcpapp scaffold <target> ./widgets
```

**From an [anymcpapp manifest](#an-anymcpapp-manifest):**

```sh
npx anymcpapp scaffold <target> examples/counter/exported/clicker.widget.json
```

**Deploying.** A public HTTPS endpoint on a free tier, with nothing for you to maintain. `anymcpapp scaffold`
writes a project with the platform's own config / IaC, so deploying takes one login and one
command. `npx anymcpapp scaffold` runs the [`@anymcpapp/scaffold`](js/packages/scaffold) package,
and the Python package has the same command (`uvx anymcpapp scaffold ...`). Both render the Jinja templates in [`templates/serverless/`](templates/serverless):

```sh
npx anymcpapp scaffold cloudflare examples/counter/exported/clicker.widget.json   # or: aws, vercel, netlify, deno, gcp
cd anymcpapp-cloudflare && npm install && npm run widgets
npx wrangler login && npm run deploy                            # → https://anymcpapp-clicker.<you>.workers.dev/mcp
```

Options: `--out DIR` (default `anymcpapp-<target>`), `--name NAME` (default
`anymcpapp-<first widget>`), `--anymcpapp SPEC` (npm version of the dependency), `--force`, and
the opt-ins below: `--state` (server-side state), `--push` (state plus WebSocket push;
`cloudflare` and `deno` only) and `--proxy` (the [fetch proxy](#server-commands-and-the-fetch-proxy)).
To change what gets generated, or to add a platform, edit or add a directory of `*.jinja` files
under `templates/serverless/`. Each file renders to the same path minus `.jinja`, and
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

**Opt-in server-side state on serverless.** Scaffold with `--state` (or pass `state` in
`src/app.js` yourself) to let the model change displayed widgets in place (see
[Changing a displayed widget](#changing-a-displayed-widget)):

```sh
npx anymcpapp scaffold cloudflare examples/counter/exported/clicker.widget.json --state
```

- On `cloudflare`, state lives in SQLite-backed Durable Objects (on Workers Free):
  `durableObjectStore(env.ANYMCPAPP)` in `src/app.js`, the `AnyMcpAppDurableObject` class exported
  from `src/worker.js`, and its binding and migration in `wrangler.jsonc`. There's nothing to create
  by hand: `npm run deploy` provisions it. Each instance's record is in its own object, consistent
  across the Worker's isolates, and deleted 7 days after its last change.
- On the other targets, `src/app.js` uses `memoryStore()`.

`memoryStore()` keeps state in each function instance's own memory. A view that reaches an
instance that doesn't know it restores itself there, so the user's changes are never lost. But the
model's `anymcpapp_set_state` fails with "unknown widget instance" when it lands on an instance
that never saw the widget. Platforms that reuse a warm instance (Lambda, Cloudflare, Vercel, Cloud
Run, Deno Deploy at low traffic) mostly work; `netlify dev` runs every call in a fresh context, so
there it never does. For reliable set_state, pass a shared store:

```ts
import { createAnyMcpApp, keyValueStore } from "anymcpapp";

// Any key-value store with expiry: Cloudflare KV fits directly (`keyValueStore(env.MY_KV)`);
// wrap others as { get(key) -> string | null, put(key, value, { expirationTtl }) }.
const app = createAnyMcpApp(widgets, { runtimeJs, state: keyValueStore(kv) });
```

**Browser-local state instead (`localState` / `--local-state`).** Mutually exclusive with `state`.
Widgets stay frontend-only (nothing is stored on the server, so no per-user scope or
authentication is needed), but each view saves its widget's state in the user's browser
(`localStorage`, key `anymcpapp:state:<widget>:<instance id>`) whenever the widget calls
`save_changes()`. When the host shows the same instance again, typically by replaying the widget
tool's result after the chat page is reloaded, the view starts from the saved state and tells the
model about it in its context. Snapshots unused for 30 days are deleted.

The model changes an already-displayed widget with `anymcpapp_set_state`, passing the widget
name, the instance id from the widget tool's result, and only the keys to change. The server
validates the patch against the widget's schema but stores nothing: the tool's result renders a
one-line view of its own that writes the patch into `localStorage`. The widget's view, if it is
displayed in the same sandbox origin, gets a `storage` event and applies the patch at once (and
reports the new state to the model through its context); otherwise the instance starts from the
patched state the next time it is shown. A replayed `anymcpapp_set_state` result (after a page
reload) is not applied again, so it never undoes the user's later changes.

```sh
npx anymcpapp --http --local-state examples/counter/exported/clicker.widget.json
npx anymcpapp scaffold cloudflare examples/counter/exported/clicker.widget.json --local-state
```

Limits: whether the state survives a reload depends on the host, because `localStorage` belongs
to the view's sandbox origin, which the MCP Apps spec leaves to the host ("typically
per-conversation"). Where storage is unavailable, widgets start from their original state, and
`anymcpapp_set_state` can't reach them. Live updates from `anymcpapp_set_state` need the host to
give its result's view the same sandbox origin as the widget's view (each host decides); where it
doesn't, the change applies only when the widget is shown again in that origin. There is no
`anymcpapp_get_state`: the model sees the state through the views' model context. Other views
served from the same sandbox origin can read and write the same `localStorage`.

**Who can reach stored state.** Every record is scoped to the caller that displayed the widget.
A caller in another scope gets "unknown widget instance", even with the id, and its `restore`
lands in its own scope:
- stdio: the connection (one client process).
- HTTP with auth: the token's client id and subject (`authInfo.clientId`, `authInfo.extra.sub`).
- Your own rule: `createAnyMcpApp(widgets, { scope: (ctx) => ... })`, returning a stable id unique
  to one user, e.g. a verified user id your platform's auth sets. Never return a value that
  several users share: they could read and change each other's widgets.
- Anonymous HTTP (no auth, no `scope` result): **no scope, so no server-side state.** HTTP MCP is
  per-request with no session to bind to, so the server refuses to store anything for these
  callers: their widgets are stateless (no `anymcpapp_get_state` / `_set_state` / `_comm` tools, a
  frontend-only payload), and it logs a notice once per process.

**`allowSharedState` / `--allow-shared-state` (unsafe, opt-in).** Puts every anonymous HTTP caller
in one shared scope, where anyone who can reach the endpoint and holds a widget's instance id can
read and change it, so one user's widget state can leak into another user's chat. Use it only for
local development or an endpoint only you can reach. It needs `state`, logs a warning when the app
is created, and `anymcpapp scaffold` prints a warning and writes one into the generated
`src/app.js` and `README.md`:

```sh
npx anymcpapp --http --state --allow-shared-state examples/counter/exported/clicker.widget.json   # local, single user
npx anymcpapp scaffold cloudflare examples/counter/exported/clicker.widget.json --push --allow-shared-state   # testing only
```

Over stdio the flag is not needed (each connection has its own scope). Without it, `npx anymcpapp
--http --state` keeps no state, since the CLI has no authentication.

Store keys are `<hash of scope>:<instance id>`, so one shared store can serve every user.

Costs of opting in: each user change writes the store once, and each visible widget calls the
endpoint every 2-30 s (see `syncIntervalMs`). Check that against your platform's and store's
free-tier limits. On Cloudflare, Durable Objects Free allows 100,000 requests/day; a user change
takes about two, and so does each poll. KV Free allows only 1,000 writes/day.

**Opt-in WebSocket push instead of polling.** On platforms whose free tier serves WebSockets
(`cloudflare` and `deno`), scaffold with `--push` (implies `--state`), or pass a push hub as `push`
next to `state` yourself:

```sh
npx anymcpapp scaffold cloudflare examples/counter/exported/clicker.widget.json --push
```

Each displayed view then holds a socket open and makes
no requests until the model calls `anymcpapp_set_state`. The server then rings the view's socket,
and the view fetches the change with one `anymcpapp_comm` call, as a poll would. Only the word
`"sync"` goes over the socket; state still goes through the host, scoped as above. The socket URL
holds a hash of the instance's scoped key, not the instance id.

- **Cloudflare Workers** (Durable Objects, available on Workers Free): one object per displayed
  widget holds its socket. It hibernates while idle, so an idle object isn't billed for duration,
  and the view's 30 s pings are answered without waking it. `--push` generates this (the same
  `AnyMcpAppDurableObject` class and binding as `--state`):

  ```js
  // src/app.js
  import { createAnyMcpApp, durableObjectPushHub, durableObjectStore } from "anymcpapp";
  import { env } from "cloudflare:workers";
  export const app = createAnyMcpApp(widgets, {
    runtimeJs,
    state: durableObjectStore(env.ANYMCPAPP),
    push: durableObjectPushHub(env.ANYMCPAPP),
  });

  // src/worker.js: also export the Durable Object class
  export { AnyMcpAppDurableObject } from "anymcpapp";
  ```

  ```jsonc
  // wrangler.jsonc
  "durable_objects": { "bindings": [{ "name": "ANYMCPAPP", "class_name": "AnyMcpAppDurableObject" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["AnyMcpAppDurableObject"] }]
  ```

- **Deno Deploy**: `--push` generates `state: memoryStore(), push: memoryPushHub()`. Sockets live in the isolate that accepted them, and
  notifications reach the other isolates through Deno Deploy's app-wide `BroadcastChannel`.
- **Anything else that can turn a `Request` into a WebSocket**:
  `memoryPushHub({ upgrade: (req) => ({ socket, response }) })` (one process, or relay
  notifications with `broadcastChannel`). Or implement `PushHub` (`accept(request, channel)`,
  `notify(channel)`) on your platform's pub/sub.
- Not available on Vercel, Netlify, AWS Lambda Function URLs or Cloud Run functions: their
  functions can't hold WebSockets, so `anymcpapp scaffold` refuses `--push` there. Use `--state`; views
  there keep polling.

Views connect to `<base>/anymcpapp/push/<channel>`, where `<base>` is `publicUrl` or else the URL
the request came in on, minus `/mcp`. The widget's CSP allows that `wss://` origin. A view polls
(`syncIntervalMs`) whenever its socket is down: if it can't connect (a host CSP that blocks it, a
proxy without WebSockets), while it reconnects, and for good after 5 failures in a row. Costs per
`anymcpapp_set_state`: one hub notification (on Cloudflare, one Durable Object request; Workers
Free allows 100,000 a day) plus the view's sync. Smoke-test a deployment with
`node js/scripts/check-push.mjs https://<deployment>/mcp clicker '{"count": 5}'`.

To write your own entry point, the library is platform-neutral (web `Request`/`Response`):

```ts
import { createAnyMcpApp } from "anymcpapp";
import runtimeJs from "anymcpapp/runtime-source";
import { toLambdaHandler, toNodeListener } from "anymcpapp/adapters"; // for Lambda / Node, Express
// npx anymcpapp bundle examples/counter/exported --out src/widgets.generated.js
import { widgets } from "./widgets.generated.js"; // clicker + counter, sources inlined as { esm: { text } }

const app = createAnyMcpApp(
  [
    ...widgets,
    {
      name: "bar_chart",
      esm: { url: "https://cdn.jsdelivr.net/npm/anymcpapp-example-bar-chart@0.1.0/bar_chart.js" },
      css: { url: "https://cdn.jsdelivr.net/npm/anymcpapp-example-bar-chart@0.1.0/bar_chart.css" },
    },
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

**Opt-in fetch proxy.** Scaffold with `--proxy` to let widgets fetch, through the function, URLs
their CSP blocks (see [Server commands and the fetch proxy](#server-commands-and-the-fetch-proxy)).
`src/app.js` then passes `commands: { [FETCH_COMMAND]: fetchProxy({ maxRequests, maxBytes }) }`,
with a per-call budget sized for the platform: 40 subrequests on Cloudflare (Workers Free allows 50
per invocation), and 2-8 MiB of bodies (AWS Lambda and Netlify cap responses at 6 MB, Vercel at
4.5 MB, and base64 adds a third).

</details>

<details>
<summary><b>HTTP · Python server (your infrastructure)</b></summary>

**From an [ESM string](#an-esm-string)** (saved as a file):

```sh
uvx anymcpapp examples/counter/exported/clicker.js --host 0.0.0.0 --port 3001 --public-url https://widgets.example.org
```

**From a [URL to hosted ESM](#a-url-to-hosted-esm):**

```sh
uvx anymcpapp https://cdn.jsdelivr.net/npm/anymcpapp-example-bar-chart@0.1.0/bar_chart.js --host 0.0.0.0 --public-url https://widgets.example.org
```

**From a [Python script with a widget class](#a-python-script-with-a-widget-class):**

```sh
uvx anymcpapp examples/counter/demo_widgets.py:Counter --host 0.0.0.0 --public-url https://widgets.example.org
```

**From an [anymcpapp manifest](#an-anymcpapp-manifest):**

```sh
uvx anymcpapp examples/counter/exported/clicker.widget.json --host 0.0.0.0 --public-url https://widgets.example.org
```

**Running it.** The Python server from the stdio scenario, over Streamable HTTP at `/mcp`. Where and how it runs is up to you
(a VM, a container platform, behind your reverse proxy, a tunnel):

```sh
uvx anymcpapp examples/counter/demo_widgets.py:Counter --host 0.0.0.0 --port 3001 --public-url https://widgets.example.org
```

or from Python:

```python
# run from examples/counter, so that demo_widgets.py is importable
from anymcpapp import AnyMcpApp
from demo_widgets import Counter

app = AnyMcpApp("my widgets", host="0.0.0.0", port=3001, public_url="https://widgets.example.org")
app.add_widget(Counter, model_context=True)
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
  to pick up state the model changed. Turn this off with `AnyMcpApp(sync_interval_ms=0)`
  (`--sync-interval 0`), or have views hold a WebSocket that the server rings instead, with
  `AnyMcpApp(push=True)` (`--push`). Push sockets are served at `/anymcpapp/push/` under
  `public_url` (your proxy must pass WebSocket upgrades), or, without one, on `host` at a free
  port.

</details>

### Portable `.mcpb` bundles

**Yes, a `.mcpb` is portable.** One file works for any user, on macOS, Windows and Linux, as long as
everything it needs is either inside the bundle or published online. `anymcpapp mcpb` copies local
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
  `./my-pkg`, `-e ...` or `file://...`: `anymcpapp mcpb` warns about these, since they aren't in the
  bundle. A `package.module:Class` widget needs its package on PyPI or a git host, added with
  `--with`, or its directory bundled with `--include` (its own dependencies then go in `--with`);
  otherwise reference the script as `script.py:Class` so it's copied in.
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
channel), so save it first, like
[`examples/counter/exported/clicker.js`](examples/counter/exported/clicker.js):

```js
function render({ model, el }) {
  const btn = document.createElement("button");
  // Values may arrive as strings (e.g. "3") or be missing when the tool schema is untyped.
  const toInt = (v) => {
    const n = Number.parseInt(v, 10);
    return Number.isFinite(n) ? n : 0;
  };
  const label = () => String(model.get("label") ?? "clicks");
  const update = () => { btn.textContent = `${label()}: ${toInt(model.get("count"))}`; };
  btn.addEventListener("click", () => {
    model.set("count", toInt(model.get("count")) + 1);
    model.save_changes();
  });
  model.on("change:count", update);
  update();
  el.appendChild(btn);
}
export default { render };
```

A bare ESM file becomes a tool named after the file (`clicker`). The frontend-only server accepts any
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
https://cdn.jsdelivr.net/npm/anymcpapp-example-bar-chart@0.1.0/bar_chart.js
npm:anymcpapp-example-bar-chart@0.1.0/bar_chart.js     # shorthand for the jsDelivr URL
```

(`bar_chart.js` is the export of [`examples/bar-chart/`](examples/bar-chart) by `anymcpapp export`,
as published to npm.)

The widget's view imports the module straight from that URL. The host must send CORS headers
(CDNs and GitHub Pages do; on S3/R2, allow `GET` from `*`). Its origin is added to the widget's
CSP automatically. As with a string, wrap the URL in a manifest (`"esm": "https://…"`) to declare
state keys.

To publish your own widgets as static files (plus a `widgets.json` index and a landing page with
copy-paste client config):

```sh
npx anymcpapp static --out docs examples/counter/exported
git add docs && git commit -m "Publish widgets" && git push   # GitHub: Settings → Pages → main, /docs
```

Users then point any command above at `https://you.github.io/repo/widgets.json`. Updates
you push reach them without any action on their part. Nothing runs on your side.

#### A Python script with a widget class

An unmodified [anywidget](https://anywidget.dev) class, referenced as `path/to/script.py:ClassName`
(or `package.module:ClassName` for an installed package):

```python
# examples/counter/demo_widgets.py
import anywidget
import traitlets


class Counter(anywidget.AnyWidget):
    """A button that counts clicks. The server doubles the count (a Python observer) and caps it at 100."""

    _esm = """
    function render({ model, el }) {
      const btn = document.createElement("button");
      const out = document.createElement("span");
      // Values may arrive as strings (e.g. "3") or be missing when the tool schema is untyped.
      const toInt = (v) => {
        const n = Number.parseInt(v, 10);
        return Number.isFinite(n) ? n : 0;
      };
      const update = () => {
        btn.textContent = `count is ${toInt(model.get("count"))}`;
        out.textContent = ` doubled by Python: ${toInt(model.get("doubled"))}`;
      };
      btn.addEventListener("click", () => {
        model.set("count", toInt(model.get("count")) + 1);
        model.save_changes();
      });
      model.on("change:count", update);
      model.on("change:doubled", update);
      update();
      el.append(btn, out);
    }
    export default { render };
    """
    _css = """
    .anymcpapp-widget button { font: inherit; padding: 4px 12px; border-radius: 6px; cursor: pointer; }
    """

    count = traitlets.Int(0, help="Starting count").tag(sync=True)
    doubled = traitlets.Int(0).tag(sync=True)

    @traitlets.observe("count")
    def _double(self, change):
        self.doubled = change["new"] * 2

    @traitlets.validate("count")
    def _cap(self, proposal):
        return min(proposal["value"], 100)
```

- The public sync traits become the tool's parameters and the state the model can read and set.
  The class docstring becomes the tool description.
- Add the script's dependencies with `uvx --with numpy --with pandas anymcpapp …`, or
  `--with-editable .` for a local package. A published package works as `package.module:Class`,
  e.g. `uvx --with anymcpapp-example-bar-chart anymcpapp --stdio anymcpapp_example_bar_chart:BarChart`.
- Declare the origins the widget fetches data from (or embeds) with a `_csp` class attribute,
  as the [Vitessce example](examples/vitessce/src/vitessce_widget/__init__.py)
  does (`_csp = {"connectDomains": DATA_DOMAINS, "resourceDomains": DATA_DOMAINS}`). Both servers add them to the
  view's CSP, and `export` writes them into the manifest's `csp`. Plain anywidget ignores it.
- **Python server:** use the class as-is; everything runs.
- **Frontend-only (`npx`, serverless):** `export` it first. That writes the ESM, CSS, and a
  manifest whose schema is generated from the traits. `export` warns about anything that can't
  run without Python (`@validate`, `@observe`, `@command`, binary traits). In this example the
  doubling and the cap at 100 would be lost (compare
  [`examples/counter/exported/counter.widget.json`](examples/counter/exported/counter.widget.json)).
  `Clicker`, in the same file, has no Python behaviour and exports without warnings.

#### An anymcpapp manifest

A JSON file that names the tool, points at the ESM/CSS (a path relative to the manifest, a URL,
or an `npm:` specifier), and declares the state as a JSON Schema. The tool arguments become the
initial state, and the model is told each key's type, default and description:

```jsonc
// examples/counter/exported/clicker.widget.json
{
  "name": "clicker",
  "description": "A click counter with no Python-side behaviour, so it can be exported and served frontend-only.",
  "esm": "./clicker.js",
  "css": "./clicker.css",
  "inputSchema": {
    "type": "object",
    "properties": {
      "count": { "type": "integer", "description": "Starting count", "default": 0 },
      "label": { "type": "string", "description": "Button label", "default": "clicks" }
    },
    "additionalProperties": false
  }
}
```

Optional keys, as in the manifest `anymcpapp export` writes for the
[Vitessce example](examples/vitessce):
- `initialState`: state that is not a tool argument (Vitessce's `_data_domains`).
- `csp`: `connectDomains` / `resourceDomains` the widget fetches from or embeds (Vitessce's data
  hosts).
- `modelContext`: `false` stops mirroring the user's changes into the model's context.

Every command accepts:
- a manifest path or URL;
- a directory (every `*.widget.json` inside);
- an index (`{"widgets": ["./a.widget.json", "./b.widget.json"]}`), which `static` writes.

### Frontend-only vs Python

**Frontend-only** (`npx`, serverless):
- Widget logic lives only in the ES module.
- `model.get/set/on/save_changes` work, with state living in the view. The view makes no server
  calls.
- `model.send()` is a no-op and `experimental.invoke()` rejects, except for the server's own
  [commands](#server-commands-and-the-fetch-proxy) (opt-in, e.g. the fetch proxy).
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
### Server commands and the fetch proxy

The npx server (and serverless functions built on it) can answer `experimental.invoke` with
commands written in JS, passed to `createAnyMcpApp` as `commands`. Each one is
`(msg, buffers, ctx) => [response, buffers?]`, called over the app-only `anymcpapp_invoke` tool,
with or without `--state`. Widget tool results list the command names, and the view sends
`experimental.invoke(name, ...)` for those names to the server, and other names to a Python backend
if there is one.

The one built in is the **fetch proxy**, `fetchProxy()` under the name `FETCH_COMMAND`
(`"anymcpapp_fetch"`). It's for widgets that read data from hosts their CSP doesn't list, such as
a Zarr store the user points the widget at (this is what the
[Vitessce example](examples/vitessce) does):

```js
// examples/vitessce/src/vitessce_widget/widget.js (createProxyFetch, simplified)
// batch: [{ request: { url, offset?, length?, suffixLength? }, resolve, reject }, ...]
const [response, buffers] = await experimental.invoke(
  "anymcpapp_fetch",
  { requests: batch.map((p) => p.request) },
  { signal: AbortSignal.timeout(120_000) },
);
// response.results[i]: { status, error?, retry? }; buffers[i]: the body as a DataView (empty unless 2xx)
```

- Turn it on with `npx anymcpapp --proxy ...`, `anymcpapp scaffold <target> --proxy`, or
  `commands: { [FETCH_COMMAND]: fetchProxy(options) }`.
- Requests are GETs with no headers but `Range` (a server that ignores `Range` gets its body sliced).
  There are no cookies or credentials, and up to 3 redirects are followed.
- `allow(url)` decides what may be fetched. The default allows https URLs on public hosts, and
  refuses `localhost`, private, loopback and link-local IPs (cloud metadata), and `.local` /
  `.internal` names. It checks redirect targets too, but doesn't resolve hostnames. Anyone who can
  reach the server can use the proxy, so narrow `allow` to the hosts your widgets need.
- **Budget.** One call is one function invocation, so it spends at most `maxRequests`
  subrequests (default 40; Cloudflare Workers Free allows 50 per invocation) and `maxBytes` of
  bodies (default 4 MiB). Requests over the budget come back as `{ status: 0, retry: true }`, and
  the widget sends them again in a later call. A single body over `maxBytes` fails with 413.
  Batch requests (the Vitessce view sends up to 32 per call), since every call is one invocation
  and one host round trip.
- On the Python server, define the same command on the widget class
  (`@anywidget.experimental.command def anymcpapp_fetch(self, msg, buffers)`), and the view's code
  is the same with either server.

### State and sync options

The same flags mean the same thing wherever they apply:

| Flag | `npx anymcpapp` (stdio, `--http`) | `anymcpapp mcpb node` | `uvx anymcpapp` (Python) | `anymcpapp mcpb python` | `anymcpapp scaffold` |
|---|---|---|---|---|---|
| (none) | stateless | stateless | server-side state, polling | server-side state, polling | stateless |
| `--local-state` | ✓ | ✓ | n/a (always server-side) | n/a | ✓ |
| `--state` | ✓ | ✓ | always on | always on | ✓ |
| `--push` (implies `--state`) | ✓ | ✓ | ✓ | ✓ | `cloudflare`, `deno` |
| `--sync-interval MS` | ✓ | ✓ | ✓ | ✓ | `syncIntervalMs` in `src/app.js` |
| `--allow-shared-state` | `--http` only | n/a (stdio) | n/a | n/a | ✓ |
| `--proxy` | ✓ | ✓ | use a `@command` | use a `@command` | ✓ |

- `--local-state` and `--state` / `--push` are mutually exclusive.
- Push sockets go where the server is reached: under `--public-url` when set, otherwise the
  request's origin over HTTP, or a dedicated 127.0.0.1 listener at a free port over stdio.
- A view whose socket can't connect (for example, a host CSP that blocks `ws://127.0.0.1`) polls
  at `--sync-interval` instead.

### Changing a displayed widget

How the model changes a widget that's already in the chat depends on the server and the host:

| Server | Host lists app-provided tools | Host doesn't (e.g. Claude, 2026-12) |
|---|---|---|
| npx / serverless (default, stateless) | in place: `<widget>_set_state` | **re-render**: the model calls the widget tool again with the full state |
| npx / serverless with `--state` / `state` | in place | in place: `anymcpapp_set_state`, views poll (or, with `push`, get a WebSocket ring) |
| Python | in place | in place: `anymcpapp_set_state`, views poll (or, with `--push`, get a WebSocket ring) |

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
  visible, backing off to 30 s). It updates within seconds. With `npx anymcpapp`, `.mcpb` bundles,
  the Python server, and on Cloudflare Workers and Deno Deploy, you can opt in to WebSocket push
  instead (`--push`), so views make no requests until the model changes something (see
  [State and sync options](#state-and-sync-options)).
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
