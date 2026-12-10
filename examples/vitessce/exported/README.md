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

The view fetches data from vitessce.io (or a subdomain), AWS S3, Google Cloud Storage and
Cloudflare R2 (`*.r2.dev`, `*.r2.cloudflarestorage.com`): those origins are declared in the
manifest's `csp`, and the host blocks everything else. Zarr stores on other public https hosts are
read through the server's fetch proxy, which is opt-in:

```sh
npx -y anymcpapp-example-vitessce --proxy
uv run serverless/scaffold.py cloudflare npm:anymcpapp-example-vitessce/vitessce.widget.json --proxy   # from an anymcpapp checkout
```

See the [Python package's README](https://pypi.org/project/anymcpapp-example-vitessce/) for details.
