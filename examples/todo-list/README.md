# todo-list-widget

A todo list written in [React](https://react.dev) (React and htm imported from esm.sh, with no
build step), as an ordinary [anywidget](https://anywidget.dev). Like the other
[anymcpapp](https://github.com/keller-mark/anymcpapp) examples, it starts as a Python package
containing an anywidget, with **no anymcpapp dependency** and nothing published.

```
todo-list/
  pyproject.toml                    depends on anywidget and traitlets only
  src/todo_list_widget/
    __init__.py                     class TodoList(anywidget.AnyWidget)
    widget.js, widget.css           its front end (_esm / _css)
```

In a notebook:

```python
from todo_list_widget import TodoList

TodoList(title="Groceries", items=["milk", {"text": "eggs", "done": True}])
```

State (the MCP tool's arguments): `title`, `items` (`[{"text", "done"}]`, where plain strings
are accepted) and `filter` (`all` / `active` / `done`). A `@validate` cleans `items`.

## From anywidget to MCP App

You need [uv](https://docs.astral.sh/uv/) and Node.js 20+. Run everything from this directory.
[`bar-chart/`](../bar-chart#from-anywidget-to-mcp-app) explains each step in more detail.

**1. Try it locally** with the Python server. The validator runs, and the model can add, check
off or remove items of the displayed list in place with `anymcpapp_set_state`:

```sh
uvx --with-editable . anymcpapp --port 3001 todo_list_widget:TodoList   # http://127.0.0.1:3001/mcp
claude mcp add todo-list -- uvx --with-editable "$PWD" anymcpapp --stdio todo_list_widget:TodoList
```

**2. Deploy it to a serverless platform.** Export the front end (which warns that `_clean_items`
won't run, since the view accepts the same shapes), then generate the project:

```sh
uvx --with-editable . anymcpapp export todo_list_widget:TodoList --out mcpapp
npx -y anymcpapp scaffold cloudflare mcpapp --name todo-list   # or aws, vercel, netlify, deno, gcp
cd anymcpapp-cloudflare && npm install && npm run widgets      # then see its README.md to deploy
```

**3. Or package it for Claude Desktop** as a `.mcpb`. Use the frontend-only server (from the
export above) or the Python server (the package's source is bundled with `--include`, which
needs an anymcpapp release newer than 0.3.0):

```sh
npx -y anymcpapp mcpb node mcpapp --name todo-list                                       # -> todo-list.mcpb
uvx anymcpapp mcpb python todo_list_widget:TodoList --include src/todo_list_widget --name todo-list
```

For the same steps with published packages, see [`published-counter/`](../published-counter).
