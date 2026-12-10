# anymcpapp-example-vitessce

An example for [anymcpapp](https://github.com/keller-mark/anymcpapp): [Vitessce](https://vitessce.io),
served as an MCP App by the frontend-only (stateless) server. No Python needed: the widget's logic
is all in `vitessce.js`, which was exported from the Python package
[`anymcpapp-example-vitessce`](https://pypi.org/project/anymcpapp-example-vitessce/).

```sh
npx -y anymcpapp-example-vitessce                          # stdio, for Claude Desktop / Claude Code / VS Code
npx -y anymcpapp-example-vitessce --http --port 3001       # Streamable HTTP at http://127.0.0.1:3001/mcp
claude mcp add vitessce -- npx -y anymcpapp-example-vitessce
```

It accepts every `npx anymcpapp` option (`--http`, `--state`, `static`, ...). The files can
also be used without this package's command, straight from the npm CDN:

```sh
npx -y anymcpapp npm:anymcpapp-example-vitessce/vitessce.widget.json
```

**Deploy it** to a serverless platform's free tier (for Claude.ai and other clients that only
connect over HTTP), or **package it** as a double-clickable Claude Desktop extension:

```sh
npx -y anymcpapp-example-vitessce scaffold cloudflare   # or: aws, vercel, netlify, deno, gcp → ./anymcpapp-cloudflare
npx -y anymcpapp-example-vitessce mcpb node             # → anymcpapp-example-vitessce.mcpb (the server, bundled; nothing to install)
```

These run `npx anymcpapp scaffold` / `npx anymcpapp mcpb` with this package's widget, and take
their options (`--state`, `--push`, `--proxy`, `--out`, ...). Without this package, use the CDN:

```sh
npx -y anymcpapp scaffold cloudflare npm:anymcpapp-example-vitessce/vitessce.widget.json
npx -y anymcpapp mcpb node npm:anymcpapp-example-vitessce/vitessce.widget.json
```

The view fetches data from vitessce.io (or a subdomain), AWS S3, Google Cloud Storage and
Cloudflare R2 (`*.r2.dev`, `*.r2.cloudflarestorage.com`): those origins are declared in the
manifest's `csp`, and the host blocks everything else. Zarr stores on other public https hosts are
read through the server's fetch proxy, which is opt-in:

```sh
npx -y anymcpapp-example-vitessce --proxy
npx -y anymcpapp-example-vitessce scaffold cloudflare --proxy
npx -y anymcpapp-example-vitessce mcpb node --proxy
```

**Before this package is published**, build the same things from the example's source in a clone
of the [anymcpapp repository](https://github.com/keller-mark/anymcpapp). Run from the repository root; this uses the published
anymcpapp CLIs and the files in `examples/vitessce/exported/`:

```sh
npx -y anymcpapp scaffold cloudflare examples/vitessce/exported --name anymcpapp-example-vitessce --proxy   # → anymcpapp-cloudflare/
npx -y anymcpapp mcpb node examples/vitessce/exported --name anymcpapp-example-vitessce --proxy             # → anymcpapp-example-vitessce.mcpb
```

The widget's files are copied into the project and inlined into the bundle, so both work anywhere.
If you changed the Python class, regenerate `exported/` first: `uv run examples/release.py export vitessce`.

See the [Python package's README](https://pypi.org/project/anymcpapp-example-vitessce/) for details.
