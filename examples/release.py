# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""Export, build, publish and bundle the published example (``published-counter/``).

Most examples are only used locally. Each example directory with ``python/pyproject.toml`` (and a
``[tool.anymcpapp-example]`` table naming its widget class) is published twice under one name:

- ``<dir>/python/``: a PyPI package, the plain anywidget (no anymcpapp dependency).
  ``uvx --with <package> anymcpapp --stdio module:Class`` runs the Python server.
- ``<dir>/npm/``: an npm package with the frontend-only export of the same class, written by
  ``anymcpapp export``. ``npx -y anymcpapp npm:<package>/<tool>.widget.json`` serves it.

    uv run examples/release.py list
    uv run examples/release.py version 0.2.0 [EXAMPLE...]  # set both packages' versions
    uv run examples/release.py export [EXAMPLE...]         # regenerate npm/ from the Python class
    uv run examples/release.py build [EXAMPLE...]          # export, then wheel + sdist + npm tarball -> examples/dist/
    uv run examples/release.py publish [EXAMPLE...] [--dry-run]   # build, then npm publish + uv publish
    uv run examples/release.py mcpb [EXAMPLE...] [--local]        # node + python .mcpb files -> examples/dist/

EXAMPLE is a directory name (``published-counter``); the default is every published example.
``mcpb`` builds bundles that reference the *published* packages (``npm:<package>@<version>/...``
and ``--with <package>==<version>``), so they work on any machine: publish first. With ``--local``
it builds from this checkout instead (the node bundle inlines the exported files, and the python
bundle includes the package's source with ``--include``; both are still portable).

Publishing uses your normal credentials: ``npm login`` (or an ``.npmrc`` token) for npm, and
``UV_PUBLISH_TOKEN`` or trusted publishing for PyPI.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import tomllib
from dataclasses import dataclass
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
DIST = HERE / "dist"


@dataclass
class Example:
    dir: Path
    package: str  # same name on PyPI and npm
    version: str
    widget: str  # module:Class

    @property
    def python(self) -> Path:
        return self.dir / "python"

    @property
    def npm(self) -> Path:
        return self.dir / "npm"

    @property
    def module_dir(self) -> Path:
        """The package's source directory (``python/src/<module>``), for ``mcpb --include``."""
        return self.python / "src" / self.widget.partition(":")[0].split(".")[0]

    @property
    def tool(self) -> str:
        """The exported tool name (``BarChart`` -> ``bar_chart``), as ``anymcpapp export`` writes it."""
        return re.sub(r"(?<!^)(?=[A-Z])", "_", self.widget.rpartition(":")[2]).lower()


def discover() -> dict[str, Example]:
    found = {}
    for pyproject in sorted(HERE.glob("*/python/pyproject.toml")):
        data = tomllib.loads(pyproject.read_text())
        widget = data.get("tool", {}).get("anymcpapp-example", {}).get("widget")
        if not widget:
            continue
        d = pyproject.parent.parent
        found[d.name] = Example(d, data["project"]["name"], data["project"]["version"], widget)
    return found


def select(names: list[str]) -> list[Example]:
    examples = discover()
    unknown = [n for n in names if n not in examples]
    if unknown:
        sys.exit(f"unknown example(s) {unknown}; available: {', '.join(examples)}")
    return [examples[n] for n in names] if names else list(examples.values())


def run(cmd: list[str], cwd: Path | None = None) -> None:
    print(f"$ {' '.join(cmd)}" + (f"   (in {cwd.relative_to(ROOT)})" if cwd else ""), file=sys.stderr)
    subprocess.run(cmd, cwd=cwd, check=True)


def set_version(ex: Example, version: str) -> None:
    pyproject = ex.python / "pyproject.toml"
    text, n = re.subn(r'(?m)^version = "[^"]*"', f'version = "{version}"', pyproject.read_text(), count=1)
    if n != 1:
        sys.exit(f"no version line in {pyproject}")
    pyproject.write_text(text)
    pkg_json = ex.npm / "package.json"
    pkg = json.loads(pkg_json.read_text())
    pkg["version"] = version
    pkg_json.write_text(json.dumps(pkg, indent=2) + "\n")
    ex.version = version


def check_versions(ex: Example) -> None:
    npm = json.loads((ex.npm / "package.json").read_text())
    if npm["name"] != ex.package or npm["version"] != ex.version:
        sys.exit(
            f"{ex.dir.name}: npm package is {npm['name']}@{npm['version']} but PyPI package is "
            f"{ex.package}=={ex.version}; run: uv run examples/release.py version <x.y.z> {ex.dir.name}"
        )


def export(ex: Example) -> None:
    """Regenerate npm/<tool>.{js,css,widget.json} with this checkout's anymcpapp."""
    for old in ex.npm.glob(f"{ex.tool}.*"):
        old.unlink()
    run(["uv", "run", "--isolated", "--no-project", "--with-editable", str(ROOT / "python"),
         "--with-editable", str(ex.python), "anymcpapp", "export", ex.widget, "--out", str(ex.npm)])


def build(ex: Example) -> Path:
    check_versions(ex)
    export(ex)
    out = DIST / ex.package
    shutil.rmtree(out, ignore_errors=True)
    out.mkdir(parents=True)
    run(["uv", "build", "--out-dir", str(out / "python"), str(ex.python)])
    run(["npm", "pack", "--pack-destination", str(out)], cwd=ex.npm)
    return out


def publish(ex: Example, dry_run: bool) -> None:
    out = build(ex)
    run(["npm", "publish", "--access", "public", *(["--dry-run"] if dry_run else [])], cwd=ex.npm)
    run(["uv", "publish", *(["--dry-run"] if dry_run else []), *map(str, sorted([*(out / "python").glob("*.whl"), *(out / "python").glob("*.tar.gz")]))])


def mcpb(ex: Example, local: bool) -> None:
    check_versions(ex)
    DIST.mkdir(exist_ok=True)
    build_py = ["uv", "run", "--project", str(ROOT / "python"), "anymcpapp", "mcpb"]
    common = ["--name", ex.package, "--version", ex.version,
              "--display-name", ex.dir.name.replace("-", " ").title() + " (anymcpapp example)"]
    if local:
        export(ex)
        node_src = [str(ex.npm)]
        python_src = [ex.widget, "--include", str(ex.module_dir)]
    else:
        node_src = [f"npm:{ex.package}@{ex.version}/{ex.tool}.widget.json"]
        python_src = [ex.widget, "--with", f"{ex.package}=={ex.version}"]
    run([*build_py, "node", *node_src, *common, "--out", str(DIST / f"{ex.package}-node.mcpb")])
    run([*build_py, "python", *python_src, *common, "--out", str(DIST / f"{ex.package}-python.mcpb")])


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="release.py", description=__doc__.split("\n\n")[0])
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("list", help="list the examples and their package names")
    v = sub.add_parser("version", help="set the version of both packages")
    v.add_argument("version")
    v.add_argument("examples", nargs="*")
    for name, help_ in [("export", "regenerate npm/ from the Python class"),
                        ("build", "export, then build the wheel, sdist and npm tarball into examples/dist/"),
                        ("publish", "build, then publish to npm and PyPI"),
                        ("mcpb", "build node and python .mcpb bundles into examples/dist/")]:
        s = sub.add_parser(name, help=help_)
        s.add_argument("examples", nargs="*")
        if name == "publish":
            s.add_argument("--dry-run", action="store_true", help="run npm/uv publish with --dry-run")
        if name == "mcpb":
            s.add_argument("--local", action="store_true", help="build from this checkout instead of the published packages")
    args = p.parse_args(argv)

    try:
        if args.command == "list":
            for name, ex in discover().items():
                print(f"{name:12} {ex.package}=={ex.version}  {ex.widget}")
            return
        for ex in select(args.examples):
            if args.command == "version":
                set_version(ex, args.version)
                print(f"{ex.package}: {args.version}")
            elif args.command == "export":
                export(ex)
            elif args.command == "build":
                build(ex)
            elif args.command == "publish":
                publish(ex, args.dry_run)
            elif args.command == "mcpb":
                mcpb(ex, args.local)
    except subprocess.CalledProcessError as e:
        sys.exit(f"error: {' '.join(map(str, e.cmd))} exited with {e.returncode}")


if __name__ == "__main__":
    main()
