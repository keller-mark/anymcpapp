"""anymcpapp command line (Python server, opt-in for widgets that need Python).

    anymcpapp [serve] module:WidgetClass [...] [--public-url URL] [--stdio]
    anymcpapp export module:WidgetClass [...] [--out DIR]

``serve`` runs the stateful Python server (validators, observers, @command work).
``export`` writes files for the frontend-only server: ``npx anymcpapp DIR/<name>.widget.json``.
"""

from __future__ import annotations

import argparse
import importlib
import os
import sys


def _load(ref: str) -> type:
    module_name, _, attr = ref.partition(":")
    if not attr:
        raise SystemExit(f"expected module:ClassName, got {ref!r}")
    if os.getcwd() not in sys.path:
        sys.path.insert(0, os.getcwd())
    obj = importlib.import_module(module_name)
    for part in attr.split("."):
        obj = getattr(obj, part)
    return obj  # type: ignore[return-value]


def _serve(argv: list[str]) -> None:
    from .server import AnyMcpApp

    p = argparse.ArgumentParser(prog="anymcpapp serve", description="Serve anywidget classes as MCP Apps (Python backend).")
    p.add_argument("widgets", nargs="+", help="widget classes as module:ClassName")
    p.add_argument("--name", default="anymcpapp")
    p.add_argument("--host", default=os.environ.get("HOST", "127.0.0.1"))
    p.add_argument("--port", type=int, default=int(os.environ.get("PORT", "3001")))
    p.add_argument("--public-url", default=os.environ.get("PUBLIC_URL"), help="URL browsers use to reach this server")
    p.add_argument("--stdio", action="store_true", help="use the stdio transport")
    args = p.parse_args(argv)

    app = AnyMcpApp(args.name, public_url=args.public_url, host=args.host, port=args.port)
    for ref in args.widgets:
        app.add_widget(_load(ref))
    app.run("stdio" if args.stdio else "http")


def _export(argv: list[str]) -> None:
    from ._export import export_widget

    p = argparse.ArgumentParser(
        prog="anymcpapp export",
        description="Export anywidget classes for the frontend-only server (npx anymcpapp <manifest>).",
    )
    p.add_argument("widgets", nargs="+", help="widget classes as module:ClassName")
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


def main(argv: list[str] | None = None) -> None:
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv and argv[0] == "export":
        _export(argv[1:])
    elif argv and argv[0] == "serve":
        _serve(argv[1:])
    else:
        _serve(argv)


if __name__ == "__main__":
    main()
