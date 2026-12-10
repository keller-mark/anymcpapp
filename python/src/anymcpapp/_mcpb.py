"""``anymcpapp mcpb``: build a double-clickable MCP Bundle (.mcpb) for Claude Desktop from widgets.

    uvx anymcpapp mcpb node   <widget...> [--state | --push | --local-state] [--proxy] [--out FILE] [options]
    uvx anymcpapp mcpb python <widget...> [--push] [--with PKG ...] [--out FILE] [options]

Ported to TypeScript as the npm package ``@anymcpapp/mcpb`` (``npx anymcpapp mcpb``): keep the two
in sync (both render the same templates; js/packages/mcpb/test checks they agree).

``node`` is the stdio · npx scenario: the frontend-only server, bundled with esbuild into one
file (``server/index.mjs``). Claude Desktop runs it with its built-in Node.js, so users need
nothing installed. Widgets: ``*.widget.json`` manifests or indexes (path or URL), directories of
manifests, AFM ``.js`` files, ESM URLs, ``npm:`` specifiers. Local sources are inlined. Stateless
by default, like ``npx anymcpapp``; ``--state``, ``--push``, ``--local-state``, ``--sync-interval``
and ``--proxy`` mean what they mean there (and in ``anymcpapp scaffold``). Building one needs
Node.js: from a checkout of the anymcpapp repository it uses the JS build there (``cd js && pnpm
install && pnpm run build``), otherwise it installs the npm ``anymcpapp`` release matching this one
(or ``--anymcpapp SPEC``) and esbuild into a temporary directory with npm.

``python`` is the stdio · Python scenario: the Python server (validators, observers, commands,
``anymcpapp_set_state``) as an MCPB ``uv`` server (manifest 0.4, experimental in MCPB). The host
installs the dependencies from the bundle's ``pyproject.toml`` with uv. This anymcpapp package is
vendored into the bundle, unless ``--anymcpapp REQUIREMENT`` names one for the host to install
instead. Widgets: the same specs, plus ``script.py:Class`` (the script is copied in; add modules
it imports with ``--include``) and ``package.module:Class`` (add the package with ``--with``, or
bundle its directory with ``--include``: bundled files are importable).
State is always kept server-side (in the Python process); ``--push`` and ``--sync-interval``
choose how views learn about the model's changes.

Code files come from the Jinja templates in ``templates/mcpb/<kind>/``.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator

from . import _templates
from ._scaffold import load_widgets, slug, widget_files

PY_PKG = _templates.PKG
#: esbuild for node bundles built outside a checkout (keep in step with js/packages/mcpb).
ESBUILD_SPEC = "^0.28.2"

CLASS_REF = re.compile(r"[^:]+\.py:[\w.]+|[\w.]+:[\w.]+")


def is_class_ref(spec: str) -> bool:
    return bool(CLASS_REF.fullmatch(spec)) and not spec.startswith("npm:")


# A --with requirement that names a path on this machine: `.`, `./pkg`, `/abs/pkg`, `C:\pkg`,
# `~/pkg`, `pkg @ file:///...`, or `-e ...`. It won't exist on the user's machine.
LOCAL_REQ = re.compile(r"^\s*(-e\b|\.{1,2}($|[/\\])|[/~]|[A-Za-z]:[/\\]|file:)|@\s*file:")


def non_portable(requirements: list[str]) -> list[str]:
    """The --with requirements that point at local files (PyPI names, versions and URLs are fine)."""
    return [r for r in requirements if LOCAL_REQ.search(r)]


def default_author() -> str:
    try:
        name = subprocess.run(["git", "config", "user.name"], capture_output=True, text=True, timeout=5).stdout.strip()
    except (OSError, subprocess.SubprocessError):
        name = ""
    return name or "anymcpapp"


def render(kind: str, context: dict[str, Any]) -> dict[str, str]:
    return _templates.render("mcpb", [kind], context)


def core_dependencies() -> list[str]:
    """This package's own (non-extra) requirements: what a vendored copy needs installed."""
    from importlib.metadata import PackageNotFoundError, requires

    try:
        reqs = requires("anymcpapp") or []
    except PackageNotFoundError:
        reqs = []
    return [r for r in reqs if ";" not in r or "extra" not in r.split(";", 1)[1]]


@contextmanager
def js_package(spec: str | None) -> Iterator[tuple[Path, list[str]]]:
    """The npm anymcpapp package's ``dist/`` and an esbuild command, for node bundles.

    A checkout's own JS build unless ``spec`` is given; otherwise ``anymcpapp@<spec>`` (default:
    this release) and esbuild installed with npm into a temporary directory.
    """
    js = _templates.CHECKOUT / "js" if _templates.CHECKOUT else None
    if spec is None and js is not None and (js / "package.json").is_file():
        dist = js / "dist"
        esbuild = js / "node_modules" / ".bin" / "esbuild"
        for f in (dist / "index.js", dist / "node.js", dist / "runtime-source.js", esbuild):
            if not f.exists():
                raise ValueError(f"{f} not found: build the JS package first (cd js && pnpm install && pnpm run build)")
        yield dist, [str(esbuild)]
        return
    npm = shutil.which("npm")
    if npm is None:
        raise ValueError("node bundles need Node.js and npm (to bundle the server with esbuild): install Node.js >= 20")
    with tempfile.TemporaryDirectory(prefix="anymcpapp-mcpb-") as tmp:
        root = Path(tmp)
        deps = {"anymcpapp": spec or _templates.version(), "esbuild": ESBUILD_SPEC}
        (root / "package.json").write_text(json.dumps({"private": True, "dependencies": deps}))
        print(f"installing anymcpapp@{deps['anymcpapp']} and esbuild with npm...", file=sys.stderr)
        subprocess.run([npm, "install", "--no-audit", "--no-fund", "--loglevel=error"], cwd=root, check=True,
                       stdout=sys.stderr)
        esbuild = shutil.which("esbuild", path=str(root / "node_modules" / ".bin"))
        if esbuild is None:
            raise ValueError("npm did not install esbuild")
        yield root / "node_modules" / "anymcpapp" / "dist", [esbuild]


def write(stage: Path, files: dict[str, str]) -> None:
    for rel, content in files.items():
        f = stage / rel
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(content)


def manifest(kind: str, name: str, args: argparse.Namespace, tools: list[dict[str, str]], tools_generated: bool) -> dict[str, Any]:
    m: dict[str, Any] = {
        "manifest_version": "0.3" if kind == "node" else "0.4",
        "name": name,
        "display_name": args.display_name or name,
        "version": args.version,
        "description": args.description or (f"Interactive widgets: {', '.join(t['name'] for t in tools)}" if tools else "Interactive widgets"),
        "author": {"name": args.author or default_author()},
        "server": (
            {
                "type": "node",
                "entry_point": "server/index.mjs",
                "mcp_config": {"command": "node", "args": ["${__dirname}/server/index.mjs"]},
            }
            if kind == "node"
            else {
                "type": "uv",
                "entry_point": "server/main.py",
                "mcp_config": {"command": "uv", "args": ["run", "--directory", "${__dirname}", "server/main.py"]},
            }
        ),
        "compatibility": {
            "platforms": ["darwin", "win32", "linux"],
            "runtimes": {"node": ">=20.0.0"} if kind == "node" else {"python": ">=3.10"},
        },
        "keywords": ["anywidget", "mcp-apps", "widgets"],
    }
    if tools:
        m["tools"] = tools
    if tools_generated:
        m["tools_generated"] = True
    if args.icon:
        m["icon"] = "icon.png"
    return m


def tool_entries(widgets: list[dict[str, Any]]) -> list[dict[str, str]]:
    return [{"name": w["name"], "description": (w.get("description") or f"Display the {w['name']} widget.").split("\n")[0]} for w in widgets]


def state_options(kind: str, args: argparse.Namespace) -> dict[str, Any]:
    """The state / sync / proxy options of a bundle, validated like ``npx anymcpapp`` and ``anymcpapp scaffold``."""
    state = getattr(args, "state", False)
    push = getattr(args, "push", False)
    local_state = getattr(args, "local_state", False)
    proxy = getattr(args, "proxy", False)
    sync_interval_ms = getattr(args, "sync_interval", None)
    if local_state and (state or push):
        raise ValueError("--local-state is mutually exclusive with --state and --push "
                         "(pick browser-local or server-side state)")
    if sync_interval_ms is not None and sync_interval_ms < 0:
        raise ValueError("--sync-interval must be >= 0 (0: never poll)")
    if kind == "python":
        if local_state:
            raise ValueError("--local-state is for node bundles: the Python server always keeps widget state "
                             "server-side, in its process")
        if proxy:
            raise ValueError("--proxy is for node bundles: with the Python server, fetch in an "
                             "@anywidget.experimental.command instead")
        state = True
    if sync_interval_ms is not None and not (state or push):
        raise ValueError("--sync-interval needs server-side state (--state or --push)")
    return {
        "state": state or push,
        "push": push,
        "local_state": local_state,
        "proxy": proxy,
        "sync_interval_ms": sync_interval_ms,
    }


def build_node(specs: list[str], stage: Path, name: str, args: argparse.Namespace) -> dict[str, Any]:
    options = state_options("node", args)
    classes = [s for s in specs if is_class_ref(s)]
    if classes:
        raise ValueError(
            f"{classes[0]} is a Python class: export it first (uvx anymcpapp export {classes[0]} --out widgets) "
            "and bundle the widgets/ directory, or build a python bundle"
        )
    widgets = load_widgets(specs)
    with js_package(getattr(args, "anymcpapp", None)) as (dist, esbuild), tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp)
        write(src, render("node", {
            **options,
            "name": name,
            "widgets": widgets,
            "dist_index": (dist / "index.js").as_posix(),
            "dist_runtime": (dist / "runtime-source.js").as_posix(),
            "dist_node": (dist / "node.js").as_posix(),
        }))
        subprocess.run(
            [*esbuild, str(src / "server" / "entry.mjs"), "--bundle", "--platform=node", "--format=esm",
             "--target=node20", "--log-level=warning", f"--outfile={stage / 'server' / 'index.mjs'}",
             # Some dependencies call require(); give the ESM output one.
             "--banner:js=import { createRequire as __anymcpappRequire } from 'node:module'; const require = __anymcpappRequire(import.meta.url);"],
            check=True,
        )
    return manifest("node", name, args, tool_entries(widgets), tools_generated=False)


def build_python(specs: list[str], stage: Path, name: str, args: argparse.Namespace) -> dict[str, Any]:
    options = state_options("python", args)
    server = stage / "server"
    requirement = getattr(args, "anymcpapp", None)
    if requirement is None:  # vendor this package
        if not (PY_PKG / "static" / "anymcpapp.js").is_file():
            raise ValueError(f"{PY_PKG / 'static' / 'anymcpapp.js'} not found: build the JS package first (cd js && pnpm run build)")
        shutil.copytree(PY_PKG, server / "anymcpapp", ignore=shutil.ignore_patterns("__pycache__", "*.pyc", "_templates"))
        anymcpapp_deps = core_dependencies()
    else:
        anymcpapp_deps = [requirement]

    local: list[str] = []
    other: list[str] = []
    plain: list[str] = []
    for spec in specs:
        if not is_class_ref(spec):
            plain.append(spec)
            continue
        target, _, cls = spec.rpartition(":")
        if target.endswith(".py"):
            script = Path(target)
            if not script.is_file():
                raise ValueError(f"file not found: {target}")
            dest = server / "widgets" / script.name
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(script, dest)
            local.append(f"widgets/{script.name}:{cls}")
        else:
            other.append(spec)  # an installed module: needs --with <package>
    for extra in args.include:
        src = Path(extra)
        if not src.exists():
            raise ValueError(f"--include: not found: {extra}")
        dest = server / "widgets" / src.name
        dest.parent.mkdir(parents=True, exist_ok=True)
        if src.is_dir():
            shutil.copytree(src, dest, dirs_exist_ok=True, ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".*"))
        else:
            shutil.copy2(src, dest)
    widgets: list[dict[str, Any]] = []
    if plain:
        widgets = load_widgets(plain)
        write(server, widget_files(widgets))  # server/widgets/<name>.widget.json (+ .js/.css)
        local.append("widgets")

    for req in non_portable(args.with_):
        print(
            f"warning: --with {req!r} is a local path: it isn't in the bundle, so installing the bundle will fail. "
            "Publish the package to PyPI (or a git host) and use its name or a `pkg @ git+https://...` URL, "
            "or bundle the code with --include.",
            file=sys.stderr,
        )
    write(stage, render("python", {
        "name": name,
        "version": args.version,
        "vendored": requirement is None,
        "dependencies": [*anymcpapp_deps, *args.with_],
        "local_specs": local,
        "other_specs": other,
        "serve_options": [
            *(["--push"] if options["push"] else []),
            *(["--sync-interval", str(options["sync_interval_ms"])] if options["sync_interval_ms"] is not None else []),
        ],
    }))
    # Class-based widgets' tools are only known once Python imports them.
    has_classes = len(local) + len(other) > (1 if plain else 0)
    return manifest("python", name, args, tool_entries(widgets), tools_generated=has_classes)


def build(kind: str, specs: list[str], args: argparse.Namespace) -> Path:
    name = slug(args.name or (f"anymcpapp-{Path(specs[0].rpartition(':')[2] if is_class_ref(specs[0]) else specs[0]).stem.removesuffix('.widget')}"))
    out = Path(args.out or f"{name}.mcpb").resolve()
    with tempfile.TemporaryDirectory() as tmp:
        stage = Path(tmp)
        m = (build_node if kind == "node" else build_python)(specs, stage, name, args)
        if args.icon:
            shutil.copy2(args.icon, stage / "icon.png")
        (stage / "manifest.json").write_text(json.dumps(m, indent=2) + "\n")
        out.parent.mkdir(parents=True, exist_ok=True)
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
            for f in sorted(p for p in stage.rglob("*") if p.is_file()):
                z.write(f, f.relative_to(stage).as_posix())
    return out


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="anymcpapp mcpb", description="Build a double-clickable .mcpb bundle of anymcpapp widgets.")
    p.add_argument("kind", choices=["node", "python"], help="node: frontend-only (npx); python: the Python server")
    p.add_argument("widgets", nargs="+", help="manifests, directories, .js files, URLs, npm: specs; python also takes script.py:Class / module:Class")
    p.add_argument("--out", help="output file (default <name>.mcpb)")
    p.add_argument("--name", help="bundle and server name (default anymcpapp-<first widget>)")
    p.add_argument("--display-name", help="name shown in Claude Desktop")
    p.add_argument("--description", help="bundle description")
    p.add_argument("--author", help="author name (default: git config user.name)")
    p.add_argument("--version", default="0.1.0", help="bundle version (default 0.1.0)")
    p.add_argument("--icon", help="PNG icon")
    p.add_argument("--state", action="store_true",
                   help="node: server-side state, kept in the server process, so the model can change displayed "
                        "widgets in place (anymcpapp_get_state/_set_state); views poll. python: always on")
    p.add_argument("--push", action="store_true",
                   help="with --state (implied): views hold a WebSocket to the server (127.0.0.1, a free port) "
                        "and sync when the model changes their widget, instead of polling")
    p.add_argument("--local-state", action="store_true",
                   help="node: keep each widget's state in the user's browser (localStorage, under its instance "
                        "id) so it survives a page reload; nothing is stored server-side. Not with --state/--push")
    p.add_argument("--sync-interval", type=int, metavar="MS",
                   help="with server-side state: how often views poll for the model's changes "
                        "(default 2000; 0: never; with --push, only while the socket is down)")
    p.add_argument("--proxy", action="store_true",
                   help="node: views can have the server fetch public https URLs their CSP blocks "
                        "(experimental.invoke(\"anymcpapp_fetch\", ...))")
    p.add_argument("--with", dest="with_", action="append", default=[], metavar="PKG",
                   help="python: extra dependency (repeatable), e.g. numpy or your widget package")
    p.add_argument("--include", action="append", default=[], metavar="PATH",
                   help="python: extra file or directory to bundle, importable by scripts and module:Class widgets "
                        "(e.g. your widget package's directory)")
    p.add_argument("--anymcpapp", metavar="SPEC",
                   help="node: npm version spec of the anymcpapp to bundle (default: this checkout's JS build, or "
                        "the release matching this one). python: a requirement the host installs (e.g. "
                        "anymcpapp==0.2.0) instead of vendoring this anymcpapp into the bundle")
    args = p.parse_args(argv)
    if (args.with_ or args.include) and args.kind != "python":
        p.error("--with and --include only apply to python bundles")
    try:
        out = build(args.kind, args.widgets, args)
    except (ValueError, OSError, subprocess.CalledProcessError) as e:
        sys.exit(f"error: {e}")
    print(f"Wrote {out}\nDouble-click it (or drag it into Claude Desktop → Settings → Extensions) to install.")

