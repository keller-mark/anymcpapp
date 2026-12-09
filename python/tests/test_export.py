import json

from anymcpapp._export import export_widget, python_behaviour

from .widgets import Counter, D3Chart


def test_export_writes_manifest_esm_and_css(tmp_path):
    path, warnings = export_widget(Counter, tmp_path)
    manifest = json.loads(path.read_text())
    assert path.name == "counter.widget.json"
    assert manifest["esm"] == "./counter.js" and (tmp_path / "counter.js").read_text() == Counter._esm
    assert manifest["css"] == "./counter.css" and (tmp_path / "counter.css").read_text() == Counter._css
    props = manifest["inputSchema"]["properties"]
    assert props["count"] == {"type": "integer", "description": "Current count", "default": 0}
    assert props["mode"]["enum"] == ["up", "down"] and props["mode"]["default"] == "up"
    assert manifest["inputSchema"]["additionalProperties"] is False
    assert manifest["initialState"] == {"_secret": "hidden"}  # not a tool argument, still initial state
    assert "description" in manifest and "counter" in manifest["description"].lower()
    assert any("@validate _clamp" in w for w in warnings)
    assert any("@observe _on_count" in w for w in warnings)
    assert any("@command triple" in w for w in warnings)
    assert any("binary traits ['data']" in w for w in warnings)


def test_export_frontend_only_widget_has_no_warnings(tmp_path):
    path, warnings = export_widget(D3Chart, tmp_path)
    assert warnings == []
    assert json.loads(path.read_text())["inputSchema"]["properties"]["values"]["default"] == [1, 2, 3]
    assert python_behaviour(D3Chart) == []


def test_export_writes_class_csp(tmp_path):
    assert json.loads(export_widget(D3Chart, tmp_path)[0].read_text())["csp"] == {"connectDomains": ["https://*.data.example.org"]}
    assert "csp" not in json.loads(export_widget(Counter, tmp_path)[0].read_text())
