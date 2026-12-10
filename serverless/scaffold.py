# /// script
# requires-python = ">=3.10"
# dependencies = ["jinja2>=3.1"]
# ///
"""Generate a deployable serverless project that serves anymcpapp widgets.

    uv run serverless/scaffold.py <target> <widget...> [--out DIR] [--name NAME] [--anymcpapp SPEC]
        [--state] [--push] [--allow-shared-state] [--local-state] [--proxy] [--force]

Targets are the directories in ``templates/`` (cloudflare, aws, vercel, netlify, deno, gcp). Every
``*.jinja`` file under ``templates/_common/`` and ``templates/<target>/`` is rendered to the same
relative path in the output directory, minus the ``.jinja`` suffix (target files win). Templates
see ``name``, ``anymcpapp`` (the npm version spec), ``widgets`` (``name`` and ``summary``, the
first line of the description), ``target``, ``state``, ``push``, ``allow_shared_state``, ``local_state`` and ``proxy`` (the opt-ins below),
``push_targets`` and ``proxy_limits``, plus a ``json`` filter.

``--state`` opts in to server-side state (``anymcpapp_get_state`` / ``anymcpapp_set_state``; views
poll). ``--push`` (implies ``--state``; only targets in ``PUSH_TARGETS``, whose functions can hold
WebSockets) has views wait for a WebSocket ring instead of polling. On Cloudflare both use a
SQLite-backed Durable Object declared in ``wrangler.jsonc``; elsewhere state lives in each function
instance's memory.

State is stored per user: under the caller's authenticated identity (or a ``scope`` you add to
``src/app.js``). The generated endpoint is unauthenticated, so out of the box its anonymous callers
get stateless widgets. ``--allow-shared-state`` (UNSAFE; needs ``--state`` or ``--push``) puts every
anonymous caller in one shared scope instead, where anyone holding a widget's instance id can read
and change it: only for local testing or an endpoint only you can reach. The script prints a
warning when it is used.

``--local-state`` (mutually exclusive with ``--state``, ``--push`` and ``--allow-shared-state``)
keeps widgets frontend-only, but each view saves its widget's state in the user's browser
(``localStorage``, under the instance id) and reads it back when the host replays the tool result,
e.g. after a page reload. Nothing is stored server-side, so it needs no per-user scope.

``--proxy`` adds the fetch proxy command (``fetchProxy()``): a view's
``experimental.invoke("anymcpapp_fetch", ...)`` has the function fetch URLs the view's CSP blocks,
within a per-invocation budget sized for the target (``PROXY_LIMITS``).

Widgets (``*.widget.json`` manifests or indexes, directories of manifests, local ``.js`` AFM files,
``https://`` URLs and ``npm:`` specifiers) are copied into ``widgets/``. The project's
``npm run widgets`` (``anymcpapp bundle``) turns them into ``src/widgets.generated.js``.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.request
from pathlib import Path
from typing import Any, Callable
from urllib.parse import urljoin, urlparse

import jinja2

HERE = Path(__file__).resolve().parent
TEMPLATES = HERE / "templates"
TARGETS = sorted(p.name for p in TEMPLATES.iterdir() if p.is_dir() and not p.name.startswith("_"))
NAME_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
ANY_OBJECT_SCHEMA = {"type": "object", "properties": {}, "additionalProperties": True}
MANIFEST_KEYS = ("inputSchema", "initialState", "csp", "modelContext")
#: Targets whose functions can hold WebSockets on the free tier (Cloudflare: Durable Objects; Deno
#: Deploy: Deno.upgradeWebSocket + app-wide BroadcastChannel). Lambda, Vercel, Netlify and Cloud Run
#: functions can't, so views there poll.
PUSH_TARGETS = ("cloudflare", "deno")
MIB = 1024 * 1024
#: Fetch proxy budget per call (= per function invocation): subrequests, and bytes of bodies before
#: base64 (+33%) and JSON. Cloudflare Workers Free allows 50 subrequests per invocation; AWS Lambda
#: and Netlify cap responses at 6 MB, Vercel at 4.5 MB.
PROXY_LIMITS = {
    "cloudflare": (40, 8 * MIB),
    "deno": (64, 8 * MIB),
    "gcp": (64, 8 * MIB),
    "aws": (64, 3 * MIB),
    "netlify": (64, 3 * MIB),
    "vercel": (64, 2 * MIB),
}


SHARED_STATE_WARNING = """\
WARNING: --allow-shared-state makes this deployment UNSAFE for more than one user.
  Every anonymous caller of the endpoint shares one widget-state scope: anyone who can reach it and
  holds a widget's instance id can read and change that widget, so one user's widget state can leak
  into another user's chat session. Use it only for local testing or an endpoint that only you can
  reach. To serve several users, drop the flag and add authentication or a per-user `scope` in
  src/app.js (see the anymcpapp USAGE)."""

STATE_SCOPE_NOTE = """\
Note: server-side state is stored per user, and this endpoint has no authentication, so anonymous
  callers get stateless widgets until you add authentication or a per-user `scope` in src/app.js
  (see the anymcpapp USAGE). Never use a value several users share as the scope."""


def default_anymcpapp_spec() -> str:
    try:
        return "^" + json.loads((HERE.parent / "js" / "package.json").read_text())["version"]
    except (OSError, KeyError, ValueError):
        return "latest"


def slug(s: str) -> str:
    """Lowercase letters, digits and dashes: valid as a Worker, stack, project or function name."""
    return re.sub(r"[^a-z0-9-]+", "-", s.lower()).strip("-")[:50] or "anymcpapp"


def is_href(s: str) -> bool:
    return s.startswith(("http://", "https://"))


def resolve_npm(ref: str) -> str:
    return f"https://cdn.jsdelivr.net/npm/{ref[4:]}" if ref.startswith("npm:") else ref


def tool_name(ref: str) -> str:
    base = (urlparse(ref).path if is_href(ref) else ref).rstrip("/").rsplit("/", 1)[-1]
    base = re.sub(r"\.widget\.json$|\.json$|\.m?js$", "", base)
    return re.sub(r"[^A-Za-z0-9_-]+", "_", base)[:64] or "widget"


# A widget is its manifest dict, with "esm"/"css" as {"url": ...} or {"text": ...}.
Widget = dict[str, Any]


def _entries(data: Any) -> list[Any]:
    if isinstance(data, list):
        return data
    if isinstance(data, dict) and isinstance(data.get("widgets"), list):
        return data["widgets"]
    return [data]


def _from_manifest(m: Any, where: str, source: Callable[[str], dict[str, str]]) -> Widget:
    if not isinstance(m, dict) or not m.get("esm"):
        raise ValueError(f'{where}: "esm" is required')
    w: Widget = {"name": m.get("name") or tool_name(where), "esm": source(m["esm"])}
    if m.get("description"):
        w["description"] = m["description"]
    if m.get("css"):
        w["css"] = source(m["css"])
    w.update({k: m[k] for k in MANIFEST_KEYS if k in m})
    return w


def _load_file(path: Path) -> list[Widget]:
    def source(ref: str) -> dict[str, str]:
        ref = resolve_npm(ref)
        if is_href(ref):
            return {"url": ref}
        f = path.parent / ref
        if not f.is_file():
            raise ValueError(f"{path}: file not found: {f}")
        return {"text": f.read_text()}

    out: list[Widget] = []
    for entry in _entries(json.loads(path.read_text())):
        if isinstance(entry, str):
            out += _load_file((path.parent / entry).resolve())
        else:
            out.append(_from_manifest(entry, str(path), source))
    return out


def _load_url(url: str) -> list[Widget]:
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers={"Accept": "application/json"}), timeout=30) as r:
            data = json.loads(r.read())
    except Exception as e:  # noqa: BLE001
        raise ValueError(f"could not fetch {url}: {e}") from e
    out: list[Widget] = []
    for entry in _entries(data):
        if isinstance(entry, str):
            out += _load_url(urljoin(url, resolve_npm(entry)))
        else:
            out.append(_from_manifest(entry, url, lambda ref: {"url": urljoin(url, resolve_npm(ref))}))
    return out


def load_widgets(specs: list[str]) -> list[Widget]:
    """The same widget specs `npx anymcpapp` accepts."""
    widgets: list[Widget] = []
    for spec in specs:
        ref = resolve_npm(spec)
        p = Path(spec)
        if is_href(ref):
            if urlparse(ref).path.endswith(".json"):
                widgets += _load_url(ref)
            else:
                widgets.append({"name": tool_name(ref), "esm": {"url": ref}, "inputSchema": ANY_OBJECT_SCHEMA})
        elif p.is_dir():
            found = sorted(p.glob("*.widget.json"))
            if not found:
                raise ValueError(f"no *.widget.json manifests in {spec}")
            widgets += [w for f in found for w in _load_file(f.resolve())]
        elif not p.is_file():
            raise ValueError(f"file not found: {spec}")
        elif p.suffix == ".json":
            widgets += _load_file(p.resolve())
        else:
            widgets.append({"name": tool_name(spec), "esm": {"text": p.read_text()}, "inputSchema": ANY_OBJECT_SCHEMA})
    if not widgets:
        raise ValueError("no widgets given")
    seen: set[str] = set()
    for w in widgets:
        if not NAME_PATTERN.match(w["name"]):
            raise ValueError(f"invalid widget name {w['name']!r} (use letters, digits, _ and -)")
        if w["name"] in seen:
            raise ValueError(f"duplicate widget name {w['name']}")
        if "inputSchema" in w and (w["inputSchema"] or {}).get("type") != "object":
            raise ValueError(f'widget {w["name"]}: inputSchema must have type "object"')
        seen.add(w["name"])
    return widgets


def widget_files(widgets: list[Widget]) -> dict[str, str]:
    """``widgets/<name>.widget.json`` (+ ``.js``/``.css`` for local sources; URLs stay URLs)."""
    files: dict[str, str] = {}
    for w in widgets:
        def ref(src: dict[str, str], ext: str, name: str = w["name"]) -> str:
            if "url" in src:
                return src["url"]
            files[f"widgets/{name}.{ext}"] = src["text"]
            return f"./{name}.{ext}"

        manifest: dict[str, Any] = {"name": w["name"], "esm": ref(w["esm"], "js")}
        if w.get("description"):
            manifest["description"] = w["description"]
        if w.get("css"):
            manifest["css"] = ref(w["css"], "css")
        manifest.update({k: w[k] for k in MANIFEST_KEYS if k in w})
        files[f"widgets/{w['name']}.widget.json"] = json.dumps(manifest, indent=2) + "\n"
    return files


def render(target: str, context: dict[str, Any]) -> dict[str, str]:
    """Render ``templates/_common`` then ``templates/<target>``: output path -> content."""
    if target not in TARGETS:
        raise ValueError(f"unknown target {target!r} (choose from {', '.join(TARGETS)})")
    env = jinja2.Environment(
        loader=jinja2.FileSystemLoader(TEMPLATES),
        keep_trailing_newline=True,
        undefined=jinja2.StrictUndefined,
    )
    env.filters["json"] = json.dumps
    files: dict[str, str] = {}
    for base in ("_common", target):
        for path in sorted((TEMPLATES / base).rglob("*.jinja")):
            out = path.relative_to(TEMPLATES / base).as_posix().removesuffix(".jinja")
            files[out] = env.get_template(path.relative_to(TEMPLATES).as_posix()).render(context)
    return files


def scaffold(target: str, specs: list[str], out: Path, name: str | None = None,
             anymcpapp: str | None = None, force: bool = False,
             state: bool = False, push: bool = False, proxy: bool = False,
             allow_shared_state: bool = False, local_state: bool = False) -> dict[str, str]:
    if local_state and (state or push or allow_shared_state):
        raise ValueError("--local-state is mutually exclusive with --state, --push and --allow-shared-state "
                         "(pick browser-local or server-side state)")
    if allow_shared_state and not (state or push):
        raise ValueError("--allow-shared-state needs --state (or --push)")
    if push and target not in PUSH_TARGETS:
        raise ValueError(
            f"--push needs a platform whose functions can hold WebSockets ({', '.join(PUSH_TARGETS)}); "
            f"on {target}, use --state alone (views poll)"
        )
    widgets = load_widgets(specs)
    if out.exists() and any(out.iterdir()) and not force:
        raise ValueError(f"{out} is not empty (pass --force to write into it anyway)")
    context = {
        "name": slug(name or f"anymcpapp-{widgets[0]['name']}"),
        "anymcpapp": anymcpapp or default_anymcpapp_spec(),
        "widgets": [{"name": w["name"], "summary": (w.get("description") or "").split("\n")[0]} for w in widgets],
        "target": target,
        "state": state or push,
        "push": push,
        "allow_shared_state": allow_shared_state,
        "local_state": local_state,
        "push_targets": PUSH_TARGETS,
        "proxy": proxy,
        "proxy_limits": {
            "max_requests": PROXY_LIMITS[target][0],
            "max_bytes": PROXY_LIMITS[target][1],
            "max_bytes_label": f"{PROXY_LIMITS[target][1] // MIB} MiB",
        },
    }
    files = {**render(target, context), **widget_files(widgets)}
    for rel, content in files.items():
        f = out / rel
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(content)
    return files


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="scaffold.py", description="Generate a deployable serverless project for anymcpapp widgets.")
    p.add_argument("target", choices=TARGETS)
    p.add_argument("widgets", nargs="+", help="*.widget.json, a directory of them, a widgets.json index (path or URL), an AFM .js file or URL, or npm:pkg/file.js")
    p.add_argument("--out", help="output directory (default anymcpapp-<target>)")
    p.add_argument("--name", help="project / function / worker name (default anymcpapp-<first widget>)")
    p.add_argument("--anymcpapp", help="version spec of the anymcpapp npm dependency")
    p.add_argument("--state", action="store_true",
                   help="server-side state: the model changes displayed widgets in place (views poll)")
    p.add_argument("--push", action="store_true",
                   help=f"with --state (implied): views wait for a WebSocket ring instead of polling ({', '.join(PUSH_TARGETS)} only)")
    p.add_argument("--allow-shared-state", action="store_true",
                   help="UNSAFE for more than one user. With --state/--push: anonymous callers share one widget-state "
                        "scope, so anyone holding a widget's instance id can read and change it. Without it, anonymous "
                        "callers get stateless widgets. Only for local testing or an endpoint only you can reach")
    p.add_argument("--local-state", action="store_true",
                   help="keep each widget's state in the user's browser (localStorage, under its instance id) so it "
                        "survives a page reload; nothing is stored server-side. Not with --state/--push")
    p.add_argument("--proxy", action="store_true",
                   help="fetch proxy: views can have the function fetch URLs their CSP blocks "
                        "(experimental.invoke(\"anymcpapp_fetch\", ...))")
    p.add_argument("--force", action="store_true", help="write into a non-empty directory")
    args = p.parse_args(argv)
    out = Path(args.out or f"anymcpapp-{args.target}").resolve()
    try:
        scaffold(args.target, args.widgets, out, name=args.name, anymcpapp=args.anymcpapp, force=args.force,
                 state=args.state, push=args.push, proxy=args.proxy, allow_shared_state=args.allow_shared_state,
                 local_state=args.local_state)
    except ValueError as e:
        sys.exit(f"error: {e}")
    if args.allow_shared_state:
        print(SHARED_STATE_WARNING + "\n", file=sys.stderr)
    elif args.state or args.push:
        print(STATE_SCOPE_NOTE + "\n", file=sys.stderr)
    print(f"Wrote {out}\n\nNext:\n  cd {out}\n  npm install && npm run widgets\n\nThen see README.md there to deploy.")


if __name__ == "__main__":
    main()
