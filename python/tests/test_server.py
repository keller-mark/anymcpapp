import json
from importlib import resources

import pytest
from mcp.shared.memory import create_connected_server_and_client_session
from starlette.testclient import TestClient

from anymcpapp import COMM_TOOL, GET_STATE_TOOL, RESULT_KEY, AnyMcpApp

from .widgets import Counter, D3Chart

pytestmark = pytest.mark.anyio

HAS_RUNTIME = resources.files("anymcpapp").joinpath("static/anymcpapp.js").is_file()


@pytest.fixture
def anyio_backend():
    return "asyncio"


def make_app(**kwargs) -> AnyMcpApp:
    app = AnyMcpApp("test", **kwargs)
    app.add_widget(Counter)
    app.add_widget(D3Chart)
    return app


async def call(session, name, args):
    return await session.call_tool(name, args)


async def comm(session, instance, data, buffers=(), restore=None):
    args = {"instance": instance, "message": {"data": data, "buffers": list(buffers)}}
    if restore:
        args["restore"] = restore
    res = await session.call_tool(COMM_TOOL, args)
    assert not res.isError, res.content
    return res.structuredContent


async def test_tools_and_metadata():
    app = make_app()
    async with create_connected_server_and_client_session(app.mcp._mcp_server) as s:
        tools = {t.name: t for t in (await s.list_tools()).tools}
        assert set(tools) == {"counter", "d3_chart", COMM_TOOL, GET_STATE_TOOL}

        counter = tools["counter"]
        assert counter.meta["ui"]["resourceUri"] == "ui://anymcpapp/counter.html"
        assert "A counter button." in counter.description
        props = counter.inputSchema["properties"]
        assert set(props) == {"count", "doubled", "mode"}  # no _secret, no Bytes
        assert "Current count" in props["count"]["description"]
        assert counter.inputSchema.get("required", []) == []
        assert counter.outputSchema is None

        assert tools[COMM_TOOL].meta == {"ui": {"visibility": ["app"]}}


async def test_resource_csp_and_html():
    app = make_app(public_url="https://example.trycloudflare.com/")
    async with create_connected_server_and_client_session(app.mcp._mcp_server) as s:
        meta = {}
        for uri in ("ui://anymcpapp/counter.html", "ui://anymcpapp/d3_chart.html"):
            if not HAS_RUNTIME:
                pytest.skip("JS runtime bundle not built")
            contents = (await s.read_resource(uri)).contents[0]
            assert contents.mimeType == "text/html;profile=mcp-app"
            assert '<div id="anymcpapp-root">' in contents.text
            assert "</script" not in contents.text.split('<script type="module">', 1)[1].rsplit("</script>", 1)[0]
            meta[uri] = contents.meta["ui"]["csp"]
        counter_csp = meta["ui://anymcpapp/counter.html"]
        assert "https://esm.sh" in counter_csp["resourceDomains"]
        assert "https://example.trycloudflare.com" in counter_csp["resourceDomains"]
        assert "https://example.trycloudflare.com" in counter_csp["connectDomains"]
        # absolute-URL imports in the widget's ESM are detected and declared
        assert "https://cdn.skypack.dev" in meta["ui://anymcpapp/d3_chart.html"]["resourceDomains"]
        assert "https://cdn.skypack.dev" not in counter_csp["resourceDomains"]


async def test_create_instance_payload():
    app = make_app()
    async with create_connected_server_and_client_session(app.mcp._mcp_server) as s:
        res = await call(s, "counter", {"count": 3, "mode": "down"})
        assert not res.isError
        p = res.structuredContent[RESULT_KEY]
        assert p["widget"] == "counter" and p["version"] == 1 and p["model_context"] is True and p["backend"] is True
        assert p["esm"] == {"text": Counter._esm}
        assert p["css"] == {"text": Counter._css}
        assert p["state"] == {"count": 3, "doubled": 6, "mode": "down", "_secret": "hidden"}
        assert p["buffer_paths"] == [["data"]] and p["buffers"] == [""]
        assert p["instance"] in res.content[0].text


async def test_invalid_arguments_are_tool_errors():
    app = make_app()
    async with create_connected_server_and_client_session(app.mcp._mcp_server) as s:
        res = await call(s, "counter", {"count": -1})
        assert res.isError
        assert "count must be >= 0" in res.content[0].text


async def test_update_runs_validators_and_observers():
    app = make_app()
    async with create_connected_server_and_client_session(app.mcp._mcp_server) as s:
        instance = (await call(s, "counter", {})).structuredContent[RESULT_KEY]["instance"]
        out = await comm(s, instance, {"method": "update", "state": {"count": 500}, "buffer_paths": []})
        updates = [m["data"]["state"] for m in out["messages"]]
        assert {"count": 100} in updates  # validator clamped the front end's value
        assert {"doubled": 200} in updates  # observer ran
        assert all(m["data"]["method"] == "update" for m in out["messages"])  # echo updates dropped

        state = json.loads((await call(s, GET_STATE_TOOL, {"instance": instance})).content[0].text)["state"]
        assert state["count"] == 100 and state["doubled"] == 200


async def test_binary_update():
    app = make_app()
    async with create_connected_server_and_client_session(app.mcp._mcp_server) as s:
        instance = (await call(s, "counter", {})).structuredContent[RESULT_KEY]["instance"]
        await comm(s, instance, {"method": "update", "state": {}, "buffer_paths": [["data"]]}, ["AQID"])
        state = json.loads((await call(s, GET_STATE_TOOL, {"instance": instance})).content[0].text)["state"]
        assert state["data"] == "<3 bytes>"


async def test_experimental_command_roundtrip():
    app = make_app()
    async with create_connected_server_and_client_session(app.mcp._mcp_server) as s:
        instance = (await call(s, "counter", {})).structuredContent[RESULT_KEY]["instance"]
        out = await comm(
            s,
            instance,
            {"method": "custom", "content": {"id": "abc", "kind": "anywidget-command", "name": "triple", "msg": {"x": 5}}},
            ["AQ=="],
        )
        [msg] = out["messages"]
        assert msg["data"]["content"] == {
            "id": "abc",
            "kind": "anywidget-command-response",
            "response": {"tripled": 15, "nbuf": 1},
        }
        assert msg["buffers"] == ["Bw=="]


async def test_unknown_instance_and_restore():
    app = make_app()
    async with create_connected_server_and_client_session(app.mcp._mcp_server) as s:
        out = await comm(s, "gone", {"method": "update", "state": {"count": 4}})
        assert out == {"messages": [], "unknown_instance": True}

        out = await comm(
            s,
            "gone",
            {"method": "update", "state": {"count": 4}},
            restore={"widget": "counter", "state": {"count": 4, "mode": "down"}, "buffer_paths": [], "buffers": []},
        )
        assert "unknown_instance" not in out
        state = json.loads((await call(s, GET_STATE_TOOL, {"instance": "gone"})).content[0].text)["state"]
        assert state["count"] == 4 and state["mode"] == "down" and state["doubled"] == 8


async def test_public_url_serves_assets():
    app = make_app(public_url="https://example.test")
    async with create_connected_server_and_client_session(app.mcp._mcp_server) as s:
        p = (await call(s, "counter", {})).structuredContent[RESULT_KEY]
    url = p["esm"]["url"]
    assert url.startswith("https://example.test/anymcpapp/assets/") and url.endswith(".js")
    client = TestClient(app.streamable_http_app())
    r = client.get(url.removeprefix("https://example.test"), headers={"Origin": "https://abc.claudemcpcontent.com"})
    assert r.status_code == 200
    assert r.text == Counter._esm
    assert r.headers["content-type"].startswith("text/javascript")
    assert r.headers["access-control-allow-origin"] == "*"  # module scripts are fetched in CORS mode
    assert client.get("/anymcpapp/assets/nope.js").status_code == 404


def test_rejects_non_anywidget_and_duplicates():
    app = AnyMcpApp()
    with pytest.raises(TypeError):
        app.add_widget(dict)  # type: ignore[arg-type]
    app.add_widget(Counter)
    with pytest.raises(ValueError):
        app.add_widget(Counter)


def test_instance_eviction_closes_widgets():
    app = AnyMcpApp(max_instances=2)
    spec = app.add_widget(Counter)
    for _ in range(3):
        app._create_instance(spec, {})
    assert len(app._instances) == 2


async def test_validator_coercion_without_change_is_sent_back():
    # count is already 100; the view sends 101; the validator caps it to 100 -> no trait change,
    # so ipywidgets sends nothing. anymcpapp must still correct the view.
    app = make_app()
    async with create_connected_server_and_client_session(app.mcp._mcp_server) as s:
        instance = (await call(s, "counter", {"count": 100})).structuredContent[RESULT_KEY]["instance"]
        out = await comm(s, instance, {"method": "update", "state": {"count": 101}, "buffer_paths": []})
        assert out["messages"] == [
            {"data": {"method": "update", "state": {"count": 100}, "buffer_paths": []}, "buffers": []}
        ]
        # and no spurious correction when Python keeps the value as sent
        out = await comm(s, instance, {"method": "update", "state": {"count": 50}, "buffer_paths": []})
        assert all("count" not in m["data"]["state"] or m["data"]["state"]["count"] == 50 for m in out["messages"])
