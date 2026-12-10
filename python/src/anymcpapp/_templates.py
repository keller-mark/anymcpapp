"""The Jinja templates of ``anymcpapp scaffold`` and ``anymcpapp mcpb``.

One set of templates (``templates/`` at the root of the anymcpapp repository) is rendered by both
this package (Jinja2) and the npm packages ``@anymcpapp/scaffold`` and ``@anymcpapp/mcpb``
(nunjucks), so they stick to the syntax both engines share: no list ``+``, no ``is not``. The JS
build copies them into ``anymcpapp/_templates/`` for the wheel; in a checkout they are read from
the repository directly, so edits show up without a rebuild.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

PKG = Path(__file__).resolve().parent
#: The repository root when running from a checkout (python/src/anymcpapp), else None.
CHECKOUT: Path | None = PKG.parents[2] if PKG.parent.name == "src" and (PKG.parents[2] / "templates").is_dir() else None


class MissingExtra(ValueError):
    """An optional dependency of a command is not installed."""

    def __init__(self, extra: str, command: str) -> None:
        super().__init__(
            f"anymcpapp {command} needs the '{extra}' extra: uvx --from 'anymcpapp[{extra}]' anymcpapp {command} ... "
            f"(or pip install 'anymcpapp[{extra}]')"
        )


def templates_dir(kind: str) -> Path:
    """``serverless`` or ``mcpb``."""
    for base in ([CHECKOUT / "templates"] if CHECKOUT else []) + [PKG / "_templates"]:
        if (base / kind).is_dir():
            return base / kind
    raise RuntimeError(
        f"anymcpapp's {kind} templates are missing from {PKG / '_templates'} "
        "(building from a checkout? run the JS build first: cd js && pnpm run build)"
    )


def json_filter(value: Any, indent: int | None = None) -> str:
    return json.dumps(value, indent=indent)


def render(kind: str, bases: list[str], context: dict[str, Any], command: str) -> dict[str, str]:
    """Render every ``*.jinja`` under ``<kind>/<base>`` for each base in order (later bases win):
    output path (minus ``.jinja``) -> content."""
    try:
        import jinja2
    except ImportError as e:
        raise MissingExtra(command, command) from e
    root = templates_dir(kind)
    env = jinja2.Environment(
        loader=jinja2.FileSystemLoader(root), keep_trailing_newline=True, undefined=jinja2.StrictUndefined
    )
    env.filters["json"] = json_filter
    files: dict[str, str] = {}
    for base in bases:
        for path in sorted((root / base).rglob("*.jinja")):
            out = path.relative_to(root / base).as_posix().removesuffix(".jinja")
            files[out] = env.get_template(path.relative_to(root).as_posix()).render(context)
    return files


def version() -> str:
    from importlib.metadata import PackageNotFoundError
    from importlib.metadata import version as _version

    try:
        return _version("anymcpapp")
    except PackageNotFoundError:
        return "0.0.0"
