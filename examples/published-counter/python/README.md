# anymcpapp-example-counter

A step counter written as an ordinary [anywidget](https://anywidget.dev): `+` / `−` buttons, a
minimum and a maximum, a sparkline of recent values, and a `reset` command. It has no anymcpapp
dependency. It is an example for [anymcpapp](https://github.com/keller-mark/anymcpapp), which
serves it as an MCP App:

```sh
uvx --with anymcpapp-example-counter anymcpapp --stdio anymcpapp_example_counter:Counter
```

In a notebook:

```python
from anymcpapp_example_counter import Counter

Counter(count=5, step=2, minimum=0, maximum=20)
```

State (the MCP tool's arguments): `label`, `count`, `step`, `minimum`, `maximum` and `history`
(the last 20 values). A validator keeps `count` within the bounds, an observer records `history`,
and `reset` is an `@anywidget.experimental.command`.

The frontend-only export of this widget is on npm as
[`anymcpapp-example-counter`](https://www.npmjs.com/package/anymcpapp-example-counter). See
[the example's README](https://github.com/keller-mark/anymcpapp/tree/main/examples/published-counter)
for how both packages are made and used.
