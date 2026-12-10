"""anymcpapp mcpb

Builds .mcpb bundles of both kinds and runs the bundled servers over stdio the way Claude Desktop
would (`node server/index.mjs`, `uv run --directory <bundle> server/main.py`). Needs the JS build
(js/dist, js/node_modules) and Node >= 20 on PATH or in $NODE; the python test needs network
access for uv to install the bundle's dependencies.
"""

import json
import os
import shutil
import subprocess
import zipfile
from pathlib import Path

import pytest

from anymcpapp import _mcpb as b

ROOT = Path(__file__).resolve().parents[2]
NODE = os.environ.get("NODE", "node")
CHECK = ROOT / "js" / "scripts" / "check-stdio.mjs"

ESM = 'export default { render({ model, el }) { el.textContent = `${model.get("count")}`; } };\n'
SCRIPT = '''import anywidget, traitlets
from helper_text import ESM


class Plot(anywidget.AnyWidget):
    """A plot."""
    _esm = ESM
    n = traitlets.Int(3, help="Points").tag(sync=True)
'''


def node_ok() -> bool:
    try:
        out = subprocess.run([NODE, "--version"], capture_output=True, text=True).stdout
        return int(out.lstrip("v").split(".")[0]) >= 20 and (ROOT / "js" / "dist" / "index.js").is_file()
    except (OSError, ValueError):
        return False


needs_node = pytest.mark.skipif(not node_ok(), reason="needs Node >= 20 (set $NODE) and the JS build")


def args(**kw):
    ns = b.argparse.Namespace(out=None, name=None, display_name=None, description=None, author="Test Author",
                              version="1.2.3", icon=None, with_=[], include=[], anymcpapp=None)
    for k, v in kw.items():
        setattr(ns, k, v)
    return ns


@pytest.fixture
def specs(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    (src / "counter.js").write_text(ESM)
    (src / "counter.widget.json").write_text(json.dumps({
        "name": "counter",
        "description": "A counter.\nMore.",
        "esm": "./counter.js",
        "inputSchema": {"type": "object", "properties": {"count": {"type": "integer", "default": 2}}},
    }))
    (src / "plain.js").write_text(ESM)
    (src / "my_widgets.py").write_text(SCRIPT)
    return src


def contents(path: Path) -> tuple[dict, list[str]]:
    with zipfile.ZipFile(path) as z:
        return json.loads(z.read("manifest.json")), sorted(z.namelist())


def check_stdio(cwd: Path, *command: str) -> str:
    res = subprocess.run([NODE, str(CHECK), "--cwd", str(cwd), "--", *command], capture_output=True, text=True, timeout=600)
    assert res.returncode == 0, res.stderr[-2000:]
    return res.stdout


@needs_node
def test_node_bundle(specs, tmp_path):
    out = tmp_path / "w.mcpb"
    b.build("node", [str(specs / "counter.widget.json"), str(specs / "plain.js"), "npm:some-widget@1/dist/x.js"], args(out=str(out)))
    manifest, names = contents(out)
    assert names == ["manifest.json", "server/index.mjs"]
    assert manifest["manifest_version"] == "0.3"
    assert manifest["server"]["mcp_config"] == {"command": "node", "args": ["${__dirname}/server/index.mjs"]}
    assert manifest["name"] == "anymcpapp-counter" and manifest["version"] == "1.2.3"
    assert manifest["author"] == {"name": "Test Author"}
    assert manifest["tools"][0] == {"name": "counter", "description": "A counter."}
    assert [t["name"] for t in manifest["tools"]] == ["counter", "plain", "x"]

    unpacked = tmp_path / "unpacked"
    zipfile.ZipFile(out).extractall(unpacked)
    clean = tmp_path / "clean"
    clean.mkdir()
    result = check_stdio(clean, NODE, str(unpacked / "server" / "index.mjs"))
    assert 'counter(backend=false, state={"count":2})' in result  # stateless by default (DESIGN §17)


@pytest.mark.parametrize("kind,kw,match", [
    ("node", {"local_state": True, "state": True}, "mutually exclusive"),
    ("node", {"local_state": True, "push": True}, "mutually exclusive"),
    ("node", {"sync_interval": 500}, "needs server-side state"),
    ("node", {"state": True, "sync_interval": -1}, ">= 0"),
    ("python", {"local_state": True}, "for node bundles"),
    ("python", {"proxy": True}, "for node bundles"),
])
def test_state_option_errors(kind, kw, match):
    with pytest.raises(ValueError, match=match):
        b.state_options(kind, args(**kw))


def test_state_options():
    assert b.state_options("node", args()) == {
        "state": False, "push": False, "local_state": False, "proxy": False, "sync_interval_ms": None}
    assert b.state_options("node", args(push=True))["state"] is True  # --push implies --state
    assert b.state_options("python", args())["state"] is True  # the Python server always keeps state
    assert b.state_options("python", args(sync_interval=0))["sync_interval_ms"] == 0


@needs_node
@pytest.mark.parametrize("kw,expect", [
    ({"push": True}, 'counter(backend=true, sync=2000, push, state={"count":2})'),
    ({"state": True, "sync_interval": 750}, 'counter(backend=true, sync=750, state={"count":2})'),
    ({"local_state": True, "proxy": True}, 'counter(backend=false, local_state, commands=anymcpapp_fetch, state={"count":2})'),
])
def test_node_bundle_state_options(specs, tmp_path, kw, expect):
    out = tmp_path / "w.mcpb"
    b.build("node", [str(specs / "counter.widget.json")], args(out=str(out), **kw))
    unpacked = tmp_path / "unpacked"
    zipfile.ZipFile(out).extractall(unpacked)
    result = check_stdio(tmp_path, NODE, str(unpacked / "server" / "index.mjs"))
    assert expect in result  # with push: the socket answered a ping and was rung by set_state


def test_non_portable_with():
    local = [".", "./pkg", "../pkg", "/abs/pkg", "~/pkg", "C:\\pkg", "-e ./pkg", "pkg @ file:///abs/pkg", "file:///x"]
    portable = ["numpy", "numpy>=2", "my-pkg==1.2.3", "pkg @ git+https://github.com/me/pkg@v1",
                "pkg @ https://example.org/pkg-1.0-py3-none-any.whl", "pkg[extra]~=1.0"]
    assert b.non_portable(local + portable) == local


def test_node_rejects_python_classes(specs):
    with pytest.raises(ValueError, match="export it first"):
        b.build("node", [f"{specs}/my_widgets.py:Plot"], args(out="/dev/null"))


@needs_node
@pytest.mark.skipif(shutil.which("uv") is None, reason="needs uv")
def test_python_bundle(specs, tmp_path):
    (specs / "helper_text.py").write_text(f"ESM = {ESM!r}\n")
    pkg = specs / "src" / "my_pkg"  # a local package, bundled with --include rather than published
    pkg.mkdir(parents=True)
    (pkg / "__init__.py").write_text(SCRIPT.replace("from helper_text import ESM", f"ESM = {ESM!r}").replace("Plot", "Bars"))
    out = tmp_path / "py.mcpb"
    b.build("python", [f"{specs}/my_widgets.py:Plot", str(specs / "counter.widget.json"), "my_pkg:Bars"],
            args(out=str(out), with_=["six"], include=[str(specs / "helper_text.py"), str(pkg)]))
    manifest, names = contents(out)
    assert manifest["manifest_version"] == "0.4" and manifest["server"]["type"] == "uv"
    assert manifest["server"]["mcp_config"]["args"] == ["run", "--directory", "${__dirname}", "server/main.py"]
    assert manifest["tools_generated"] is True and [t["name"] for t in manifest["tools"]] == ["counter"]
    assert "server/anymcpapp/static/anymcpapp.js" in names and "server/widgets/my_widgets.py" in names
    assert "server/widgets/counter.widget.json" in names and "pyproject.toml" in names
    pyproject = zipfile.ZipFile(out).read("pyproject.toml").decode()
    assert '"mcp>=1.26,<2"' in pyproject and '"six"' in pyproject

    assert "server/widgets/helper_text.py" in names  # --include: a module the script imports
    assert "server/widgets/my_pkg/__init__.py" in names  # --include: a package for a module:Class widget

    unpacked = tmp_path / "unpacked"
    zipfile.ZipFile(out).extractall(unpacked)
    clean = tmp_path / "clean"
    clean.mkdir()
    result = check_stdio(clean, "uv", "run", "--directory", str(unpacked), "server/main.py")
    assert 'plot(backend=true, sync=2000, state={"n":3})' in result
    assert 'counter(backend=true, sync=2000, state={"count":2})' in result
    assert 'bars(backend=true, sync=2000, state={"n":3})' in result


@needs_node
@pytest.mark.skipif(shutil.which("uv") is None, reason="needs uv")
def test_python_bundle_push(specs, tmp_path):
    out = tmp_path / "py.mcpb"
    b.build("python", [str(specs / "counter.widget.json")], args(out=str(out), push=True, sync_interval=0))
    main_py = zipfile.ZipFile(out).read("server/main.py").decode()
    assert 'OPTIONS = ["--push", "--sync-interval", "0"]' in main_py
    unpacked = tmp_path / "unpacked"
    zipfile.ZipFile(out).extractall(unpacked)
    result = check_stdio(tmp_path, "uv", "run", "--directory", str(unpacked), "server/main.py")
    assert 'counter(backend=true, sync=0, push, state={"count":2})' in result
