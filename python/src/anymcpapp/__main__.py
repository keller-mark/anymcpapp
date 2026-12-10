"""anymcpapp command line (Python server, opt-in for widgets that need Python).

    anymcpapp [serve] WIDGET [...] [--stdio] [--push] [--sync-interval MS] [--host H] [--port P] [--public-url URL]
    anymcpapp export module:WidgetClass [...] [--out DIR]
    anymcpapp scaffold TARGET WIDGET [...] [--out DIR] [--state | --push | --local-state] [--proxy] ...
    anymcpapp mcpb {node,python} WIDGET [...] [--out FILE] ...

WIDGET is an anywidget class (``module:Class`` or ``path/to/script.py:Class``), or any spec
``npx anymcpapp`` accepts: a ``*.widget.json`` manifest or index (path or URL), a directory of
manifests, an AFM ``.js`` file, an ESM URL, or ``npm:pkg@version/file.js``.

``serve`` runs the stateful Python server (validators, observers, @command work; the model can
change state with ``anymcpapp_set_state``). Views poll it for the model's changes, or with
``--push`` hold a WebSocket that the server rings. ``export`` writes files for the frontend-only
server: ``npx anymcpapp DIR/<name>.widget.json``.

``scaffold`` generates a deployable serverless project (Cloudflare, AWS, Vercel, Netlify, Deno,
Google Cloud) and ``mcpb`` builds a double-clickable Claude Desktop bundle. They need the
``scaffold`` / ``mcpb`` extras: ``uvx --from 'anymcpapp[scaffold]' anymcpapp scaffold ...``. The
npm package runs the same commands: ``npx anymcpapp scaffold ...``.
"""

from __future__ import annotations

import argparse
import importlib
import importlib.util
import os
import re
import sys
from pathlib import Path


def _is_class_ref(ref: str) -> bool:
    """``module:Class`` or ``path/to/script.py:Class`` (not a URL, ``npm:`` spec, or Windows drive)."""
    return bool(re.fullmatch(r"[^:]+\.py:[\w.]+|[\w.]+:[\w.]+", ref)) and not ref.startswith("npm:")


def _load(ref: str) -> type:
    target, _, attr = ref.rpartition(":")
    if not target or not attr:
        raise SystemExit(f"expected module:ClassName or script.py:ClassName, got {ref!r}")
    if target.endswith(".py"):
        path = Path(target).resolve()
        if not path.is_file():
            raise SystemExit(f"file not found: {target}")
        if str(path.parent) not in sys.path:
            sys.path.insert(0, str(path.parent))  # sibling imports, like `python script.py`
        spec = importlib.util.spec_from_file_location(path.stem, path)
        obj = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
        sys.modules[path.stem] = obj
        spec.loader.exec_module(obj)  # type: ignore[union-attr]
    else:
        if os.getcwd() not in sys.path:
            sys.path.insert(0, os.getcwd())
        obj = importlib.import_module(target)
    for part in attr.split("."):
        obj = getattr(obj, part)
    return obj  # type: ignore[return-value]


def _serve(argv: list[str]) -> None:
    from .server import AnyMcpApp

    p = argparse.ArgumentParser(prog="anymcpapp serve", description="Serve anywidget classes as MCP Apps (Python backend).")
    p.add_argument(
        "widgets",
        nargs="+",
        help="module:Class, script.py:Class, *.widget.json (path or URL), a directory, an AFM .js file, an ESM URL, or npm:pkg/file.js",
    )
    p.add_argument("--name", default="anymcpapp")
    p.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"))
    p.add_argument("--port", type=int, default=int(os.environ.get("PORT", "3001")))
    p.add_argument("--public-url", default=os.environ.get("PUBLIC_URL"), help="URL browsers use to reach this server")
    p.add_argument("--stdio", action="store_true", help="use the stdio transport")
    p.add_argument(
        "--push",
        action="store_true",
        help="views hold a WebSocket to this process and sync when the model changes their widget, instead of "
        "polling. Served at --public-url when set, otherwise on --host at a free port (stdio and HTTP alike)",
    )
    p.add_argument(
        "--sync-interval",
        type=int,
        metavar="MS",
        help="how often views poll for the model's changes (default 2000; 0: never; with --push, only while the "
        "socket is down)",
    )
    args = p.parse_args(argv)
    if args.sync_interval is not None and args.sync_interval < 0:
        p.error("--sync-interval must be >= 0")

    from ._synth import load_spec

    extra = {} if args.sync_interval is None else {"sync_interval_ms": args.sync_interval}
    app = AnyMcpApp(args.name, public_url=args.public_url, host=args.host, port=args.port, push=args.push, **extra)
    for ref in args.widgets:
        if _is_class_ref(ref):
            app.add_widget(_load(ref))
            continue
        try:
            widgets = load_spec(ref)
        except ValueError as e:
            raise SystemExit(str(e)) from e
        for w in widgets:
            app.add_widget(w.cls, name=w.name, description=w.description, csp=w.csp, model_context=w.model_context)
    app.run("stdio" if args.stdio else "http")


def _export(argv: list[str]) -> None:
    from ._export import export_widget

    p = argparse.ArgumentParser(
        prog="anymcpapp export",
        description="Export anywidget classes for the frontend-only server (npx anymcpapp <manifest>).",
    )
    p.add_argument("widgets", nargs="+", help="widget classes as module:ClassName or script.py:ClassName")
    p.add_argument("--out", default="anymcpapp-widgets", help="output directory (default: anymcpapp-widgets)")
    args = p.parse_args(argv)

    manifests = []
    for ref in args.widgets:
        path, warnings = export_widget(_load(ref), args.out)
        manifests.append(str(path))
        print(f"wrote {path}", file=sys.stderr)
        for w in warnings:
            print(f"  warning: {w}", file=sys.stderr)
        if warnings:
            print("  (serve it with the Python server instead if it depends on that behaviour)", file=sys.stderr)
    print(f"\nrun: npx anymcpapp {' '.join(manifests)}", file=sys.stderr)


def _tool(command: str, argv: list[str]) -> None:
    """``scaffold`` and ``mcpb``: their modules need the optional jinja2 dependency."""
    import importlib.util

    if importlib.util.find_spec("jinja2") is None:
        from ._templates import MissingExtra

        raise SystemExit(f"error: {MissingExtra(command, command)}")
    if command == "scaffold":
        from ._scaffold import main as run
    else:
        from ._mcpb import main as run
    run(argv)


def main(argv: list[str] | None = None) -> None:
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv and argv[0] == "export":
        _export(argv[1:])
    elif argv and argv[0] in ("scaffold", "mcpb"):
        _tool(argv[0], argv[1:])
    elif argv and argv[0] == "serve":
        _serve(argv[1:])
    else:
        _serve(argv)


if __name__ == "__main__":
    main()
