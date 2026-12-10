# anymcpapp-example-todo-list

An example for [anymcpapp](https://github.com/keller-mark/anymcpapp): a todo list written in
[React](https://react.dev) as an ordinary [anywidget](https://anywidget.dev), served as an MCP App.

**As an MCP server** (the Python server: items are cleaned by a validator, and the model can
add, check off or remove items of the displayed list in place with `anymcpapp_set_state`):

```sh
uvx anymcpapp-example-todo-list --stdio                 # stdio, for Claude Desktop / Claude Code / VS Code
uvx anymcpapp-example-todo-list --port 3001             # Streamable HTTP at http://127.0.0.1:3001/mcp
claude mcp add todo-list -- uvx anymcpapp-example-todo-list --stdio
```

It accepts every `anymcpapp serve` option (`--host`, `--port`, `--public-url`, `--stdio`).

**As a Claude Desktop extension:** a double-clickable `.mcpb` bundle of this Python server. Claude
Desktop installs Python, anymcpapp and this package with uv the first time it runs:

```sh
uvx anymcpapp mcpb python anymcpapp_example_todo_list:TodoList --with anymcpapp-example-todo-list --name anymcpapp-example-todo-list
```

For a serverless deployment (frontend-only, so without the validator and in-place
`anymcpapp_set_state` of the Python server), see the npm package: `npx -y anymcpapp-example-todo-list scaffold cloudflare`.

**Before this package is published**, point the bundle at the example's source instead of PyPI.
Run from the root of a clone of the [anymcpapp repository](https://github.com/keller-mark/anymcpapp):

```sh
# From this checkout: the bundle installs the package from this path, so it works only on this
# machine (anymcpapp mcpb warns about it).
uvx anymcpapp mcpb python anymcpapp_example_todo_list:TodoList --name anymcpapp-example-todo-list \
  --with "anymcpapp-example-todo-list @ file://$PWD/examples/todo-list/python"
# From GitHub, once the example is pushed: works on any machine.
uvx anymcpapp mcpb python anymcpapp_example_todo_list:TodoList --name anymcpapp-example-todo-list \
  --with "anymcpapp-example-todo-list @ git+https://github.com/keller-mark/anymcpapp@main#subdirectory=examples/todo-list/python"
# The serverless project, from the frontend-only export in examples/todo-list/exported/:
npx -y anymcpapp scaffold cloudflare examples/todo-list/exported --name anymcpapp-example-todo-list
```

`uv run examples/release.py mcpb todo-list --local` builds both `.mcpb` kinds from the checkout into
`examples/dist/`.

**In a notebook:**

```python
from anymcpapp_example_todo_list import TodoList

todos = TodoList(title="Groceries", items=["milk", {"text": "eggs", "done": True}])
todos
```

State (the tool's arguments): `title`, `items` (`[{"text", "done"}]`; plain strings are accepted)
and `filter` (`all` / `active` / `done`).

The same widget without Python is on npm as
[`anymcpapp-example-todo-list`](https://www.npmjs.com/package/anymcpapp-example-todo-list).
