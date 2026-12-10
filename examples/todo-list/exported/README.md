# anymcpapp-example-todo-list

An example for [anymcpapp](https://github.com/keller-mark/anymcpapp): a [React](https://react.dev) todo list, served as an MCP App
by the frontend-only (stateless) server. No Python needed: the widget's logic is all in
`todo_list.js`, which was exported from the Python package
[`anymcpapp-example-todo-list`](https://pypi.org/project/anymcpapp-example-todo-list/).

```sh
npx -y anymcpapp-example-todo-list                          # stdio, for Claude Desktop / Claude Code / VS Code
npx -y anymcpapp-example-todo-list --http --port 3001       # Streamable HTTP at http://127.0.0.1:3001/mcp
claude mcp add todo-list -- npx -y anymcpapp-example-todo-list
```

It accepts every `npx anymcpapp` option (`--http`, `--state`, `static`, ...). The files can
also be used without this package's command, straight from the npm CDN:

```sh
npx -y anymcpapp npm:anymcpapp-example-todo-list/todo_list.widget.json
```

**Deploy it** to a serverless platform's free tier (for Claude.ai and other clients that only
connect over HTTP), or **package it** as a double-clickable Claude Desktop extension:

```sh
npx -y anymcpapp-example-todo-list scaffold cloudflare   # or: aws, vercel, netlify, deno, gcp → ./anymcpapp-cloudflare
npx -y anymcpapp-example-todo-list mcpb node             # → anymcpapp-example-todo-list.mcpb (the server, bundled; nothing to install)
```

These run `npx anymcpapp scaffold` / `npx anymcpapp mcpb` with this package's widget, and take
their options (`--state`, `--push`, `--proxy`, `--out`, ...). Without this package, use the CDN:

```sh
npx -y anymcpapp scaffold cloudflare npm:anymcpapp-example-todo-list/todo_list.widget.json
npx -y anymcpapp mcpb node npm:anymcpapp-example-todo-list/todo_list.widget.json
```
