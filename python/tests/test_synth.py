"""Python server from non-Python widget specs (manifests, AFM files, URLs) and script.py:Class refs."""

import functools
import http.server
import json
import threading

import pytest
from mcp.shared.memory import create_connected_server_and_client_session

from anymcpapp import RESULT_KEY, AnyMcpApp
from anymcpapp.__main__ import _is_class_ref, _load
from anymcpapp._protocol import SET_STATE_TOOL
from anymcpapp._synth import load_spec

pytestmark = pytest.mark.anyio

ESM = "export default { render({ model, el }) { el.textContent = model.get('label'); } };\n"
MANIFEST = {
    "name": "clicker",
    "description": "Counts clicks.",
    "esm": "./clicker.js",
    "css": "./clicker.css",
    "inputSchema": {
        "type": "object",
        "properties": {
            "count": {"type": "integer", "default": 0, "description": "Starting count"},
            "label": {"type": "string", "default": "clicks"},
            "mode": {"enum": ["a", "b"], "default": "b"},
            "tags": {"type": "array", "default": []},
        },
        "additionalProperties": False,
    },
    "initialState": {"_internal": 5},
    "csp": {"connectDomains": ["https://data.example.org"]},
}


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
def site(tmp_path):
    (tmp_path / "clicker.js").write_text(ESM)
    (tmp_path / "clicker.css").write_text("button{}")
    (tmp_path / "clicker.widget.json").write_text(json.dumps(MANIFEST))
    (tmp_path / "widgets.json").write_text(json.dumps({"widgets": ["./clicker.widget.json"]}))
    return tmp_path


def test_manifest_becomes_widget_class(site):
    [w] = load_spec(str(site / "clicker.widget.json"))
    assert (w.name, w.description, w.csp) == ("clicker", "Counts clicks.", MANIFEST["csp"])
    inst = w.cls()
    try:
        assert inst._esm == ESM and inst._css == "button{}"
        assert (inst.count, inst.label, inst.mode, inst.tags, inst._internal) == (0, "clicks", "b", [], 5)
        assert w.cls.class_traits()["count"].help == "Starting count"
    finally:
        inst.close()


def test_specs_dirs_indexes_files(site):
    assert [w.name for w in load_spec(str(site))] == ["clicker"]
    assert [w.name for w in load_spec(str(site / "widgets.json"))] == ["clicker"]
    [w] = load_spec(str(site / "clicker.js"))
    assert w.name == "clicker" and str(w.cls._esm) == ESM
    [u] = load_spec("npm:pkg@1.0.0/dist/scatter.js")
    assert u.name == "scatter" and str(u.cls._esm) == "https://cdn.jsdelivr.net/npm/pkg@1.0.0/dist/scatter.js"
    with pytest.raises(ValueError, match="file not found"):
        load_spec(str(site / "missing.js"))


def test_manifest_url_keeps_sources_as_urls(site):
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(site))
    handler.log_message = lambda *a: None  # type: ignore[assignment]
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{httpd.server_address[1]}"
    try:
        [w] = load_spec(f"{base}/widgets.json")
        assert str(w.cls._esm) == f"{base}/clicker.js"
        assert str(w.cls._css) == f"{base}/clicker.css"
        with pytest.raises(ValueError, match="could not fetch"):
            load_spec(f"{base}/nope.json")
    finally:
        httpd.shutdown()


async def test_manifest_widget_on_python_server_supports_set_state(site):
    app = AnyMcpApp("t")
    for w in load_spec(str(site / "clicker.widget.json")):
        app.add_widget(w.cls, name=w.name, description=w.description, csp=w.csp)
    async with create_connected_server_and_client_session(app.mcp._mcp_server) as s:
        tools = {t.name: t for t in (await s.list_tools()).tools}
        assert "- count (integer, default 0): Starting count" in tools["clicker"].description
        res = await s.call_tool("clicker", {"count": 3})
        payload = res.structuredContent[RESULT_KEY]
        assert payload["state"]["count"] == 3 and payload["backend"] is True
        out = await s.call_tool(SET_STATE_TOOL, {"instance": payload["instance"], "state": {"label": "set"}})
        assert json.loads(out.content[0].text)["state"]["label"] == "set"
        bad = await s.call_tool(SET_STATE_TOOL, {"instance": payload["instance"], "state": {"mode": "z"}})
        assert bad.isError


def test_script_class_refs(tmp_path):
    (tmp_path / "helper.py").write_text("ESM = 'export default { render() {} };'\n")
    (tmp_path / "my_widgets.py").write_text(
        "import anywidget, traitlets\nfrom helper import ESM\n"
        "class Plot(anywidget.AnyWidget):\n    _esm = ESM\n    n = traitlets.Int(1).tag(sync=True)\n"
    )
    cls = _load(f"{tmp_path}/my_widgets.py:Plot")
    assert cls.__name__ == "Plot" and cls.class_traits()["n"].default() == 1

    assert _is_class_ref("pkg.mod:Widget") and _is_class_ref("dir/my_widgets.py:Plot")
    for spec in ("w.widget.json", "https://x.github.io/w/widgets.json", "npm:pkg@1/x.js", "./w.js", "widgets/"):
        assert not _is_class_ref(spec), spec
