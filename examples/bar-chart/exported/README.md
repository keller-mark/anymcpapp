# anymcpapp-example-bar-chart

An example for [anymcpapp](https://github.com/keller-mark/anymcpapp): a [D3](https://d3js.org) bar chart, served as an MCP App
by the frontend-only (stateless) server. No Python needed: the widget's logic is all in
`bar_chart.js`, which was exported from the Python package
[`anymcpapp-example-bar-chart`](https://pypi.org/project/anymcpapp-example-bar-chart/).

```sh
npx -y anymcpapp-example-bar-chart                          # stdio, for Claude Desktop / Claude Code / VS Code
npx -y anymcpapp-example-bar-chart --http --port 3001       # Streamable HTTP at http://127.0.0.1:3001/mcp
claude mcp add bar-chart -- npx -y anymcpapp-example-bar-chart
```

It accepts every `npx anymcpapp` option (`--http`, `--state`, `static`, ...). The files can
also be used without this package's command, straight from the npm CDN:

```sh
npx -y anymcpapp npm:anymcpapp-example-bar-chart/bar_chart.widget.json
```

**Deploy it** to a serverless platform's free tier (for Claude.ai and other clients that only
connect over HTTP), or **package it** as a double-clickable Claude Desktop extension:

```sh
npx -y anymcpapp-example-bar-chart scaffold cloudflare   # or: aws, vercel, netlify, deno, gcp → ./anymcpapp-cloudflare
npx -y anymcpapp-example-bar-chart mcpb node             # → anymcpapp-example-bar-chart.mcpb (the server, bundled; nothing to install)
```

These run `npx anymcpapp scaffold` / `npx anymcpapp mcpb` with this package's widget, and take
their options (`--state`, `--push`, `--proxy`, `--out`, ...). Without this package, use the CDN:

```sh
npx -y anymcpapp scaffold cloudflare npm:anymcpapp-example-bar-chart/bar_chart.widget.json
npx -y anymcpapp mcpb node npm:anymcpapp-example-bar-chart/bar_chart.widget.json
```

**Before this package is published**, build the same things from the example's source in a clone
of the [anymcpapp repository](https://github.com/keller-mark/anymcpapp). Run from the repository root; this uses the published
anymcpapp CLIs and the files in `examples/bar-chart/exported/`:

```sh
npx -y anymcpapp scaffold cloudflare examples/bar-chart/exported --name anymcpapp-example-bar-chart   # → anymcpapp-cloudflare/
npx -y anymcpapp mcpb node examples/bar-chart/exported --name anymcpapp-example-bar-chart             # → anymcpapp-example-bar-chart.mcpb
```

The widget's files are copied into the project and inlined into the bundle, so both work anywhere.
If you changed the Python class, regenerate `exported/` first: `uv run examples/release.py export bar-chart`.
