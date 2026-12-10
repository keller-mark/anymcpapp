# anymcpapp-example-counter

The frontend-only export of the [`anymcpapp-example-counter`](https://pypi.org/project/anymcpapp-example-counter/)
anywidget (a step counter with bounds and a sparkline of recent values), written by
`anymcpapp export`. It contains only `counter.js`, `counter.css` and `counter.widget.json`, and
has no dependencies. [anymcpapp](https://github.com/keller-mark/anymcpapp) serves it as an MCP App
straight from the npm CDN:

```sh
npx -y anymcpapp npm:anymcpapp-example-counter@0.1.0/counter.widget.json                  # stdio
npx -y anymcpapp scaffold cloudflare npm:anymcpapp-example-counter@0.1.0/counter.widget.json   # a serverless project
npx -y anymcpapp mcpb node npm:anymcpapp-example-counter@0.1.0/counter.widget.json        # a Claude Desktop bundle
```

Without Python, the view keeps `count` within the bounds itself, but `history` only grows on
anymcpapp's Python server. See
[the example's README](https://github.com/keller-mark/anymcpapp/tree/main/examples/published-counter).
