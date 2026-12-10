import json
import re
from importlib import resources

import pytest
from mcp.shared.memory import create_connected_server_and_client_session
from starlette.testclient import TestClient

from anymcpapp import COMM_TOOL, GET_STATE_TOOL, RESULT_KEY, AnyMcpApp
from anymcpapp._protocol import SET_STATE_TOOL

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
        assert set(tools) == {"counter", "d3_chart", COMM_TOOL, GET_STATE_TOOL, SET_STATE_TOOL}
        # The model is told which state keys exist and how to read/change them later.
        desc = tools["counter"].description
        assert "- count (integer, default 0): Current count" in desc
        assert '- mode (one of "up", "down", default "up")' in desc
        assert "_secret" not in desc and "- data" not in desc
        assert f"`{SET_STATE_TOOL}`" in desc and f"`{GET_STATE_TOOL}`" in desc
        assert "`counter_set_state`" in desc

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
        # domains declared by the class's _csp attribute
        assert "https://*.data.example.org" in meta["ui://anymcpapp/d3_chart.html"]["connectDomains"]
        assert "https://*.data.example.org" not in counter_csp["connectDomains"]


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


async def test_payload_carries_state_schema_and_sync_interval():
    app = make_app(sync_interval_ms=1500)
    async with create_connected_server_and_client_session(app.mcp._mcp_server) as s:
        res = await call(s, "counter", {"count": 3})
        payload = res.structuredContent[RESULT_KEY]
        assert set(payload["state_schema"]["properties"]) == {"count", "doubled", "mode"}
        assert payload["state_schema"]["additionalProperties"] is False
        assert payload["sync_interval_ms"] == 1500
        text = res.content[0].text
        assert '"count": 3' in text and f"`{SET_STATE_TOOL}`" in text and payload["instance"] in text


async def test_full_sync_returns_the_whole_state_for_a_reloaded_view():
    app = make_app()
    async with create_connected_server_and_client_session(app.mcp._mcp_server) as s:
        instance = (await call(s, "counter", {})).structuredContent[RESULT_KEY]["instance"]
        await comm(s, instance, {"method": "update", "state": {"count": 5}, "buffer_paths": []})  # user's change
        # The page reloads and the host replays the original tool result: the view asks for everything.
        out = await comm(s, instance, {"method": "sync", "full": True})
        merged = {}
        for m in out["messages"]:
            merged.update(m["data"]["state"])
        assert merged["count"] == 5 and merged["doubled"] == 10
        assert (await comm(s, instance, {"method": "sync"}))["messages"] == []


async def test_set_state_runs_python_and_reaches_the_view():
    app = make_app()
    async with create_connected_server_and_client_session(app.mcp._mcp_server) as s:
        instance = (await call(s, "counter", {})).structuredContent[RESULT_KEY]["instance"]
        res = await call(s, SET_STATE_TOOL, {"instance": instance, "state": {"count": 150, "mode": "down"}})
        assert not res.isError, res.content
        state = json.loads(res.content[0].text)["state"]
        assert state["count"] == 100 and state["doubled"] == 200 and state["mode"] == "down"  # validator + observer

        # The view picks the changes up on its next sync...
        out = await comm(s, instance, {"method": "sync"})
        merged = {}
        for m in out["messages"]:
            merged.update(m["data"]["state"])
        assert merged == {"count": 100, "doubled": 200, "mode": "down"}
        assert (await comm(s, instance, {"method": "sync"}))["messages"] == []

        # ...or before its own next update, which is then applied on top.
        await call(s, SET_STATE_TOOL, {"instance": instance, "state": {"mode": "up"}})
        out = await comm(s, instance, {"method": "update", "state": {"count": 5}, "buffer_paths": []})
        states = [m["data"]["state"] for m in out["messages"]]
        assert states[0] == {"mode": "up"} and {"count": 5} not in states[:1]
        assert {"doubled": 10} in states


async def test_set_state_errors():
    app = make_app()
    async with create_connected_server_and_client_session(app.mcp._mcp_server) as s:
        instance = (await call(s, "counter", {})).structuredContent[RESULT_KEY]["instance"]
        for args, msg in [
            ({"instance": "nope", "state": {"count": 1}}, "unknown widget instance"),
            ({"instance": instance, "state": {}}, "at least one"),
            ({"instance": instance, "state": {"_secret": "x"}}, "settable keys: ['count', 'doubled', 'mode']"),
            ({"instance": instance, "state": {"count": -1}}, "count must be >= 0"),
            ({"instance": instance, "state": {"mode": "sideways"}}, "could not set counter state"),
        ]:
            res = await call(s, SET_STATE_TOOL, args)
            assert res.isError, args
            assert msg in res.content[0].text, res.content[0].text


async def test_push_gives_views_a_socket_rung_by_set_state():
    app = make_app(push=True)
    try:
        async with create_connected_server_and_client_session(app.mcp._mcp_server) as s:
            payload = (await call(s, "counter", {})).structuredContent[RESULT_KEY]
            instance, url = payload["instance"], payload["push_url"]
            assert re.fullmatch(r"ws://127\.0\.0\.1:\d+/anymcpapp/push/[0-9a-f]{32}", url)
            assert instance not in url
            assert payload["sync_interval_ms"] == 2000  # the fallback while the socket is down
            res = await s.read_resource("ui://anymcpapp/counter.html")
            csp = res.contents[0].meta["ui"]["csp"]
            ws_origin = url.split("/anymcpapp/")[0]
            assert ws_origin in csp["connectDomains"] and ws_origin not in csp["resourceDomains"]

            path = url.split(ws_origin)[1]
            client = TestClient(app.push_app(), base_url="http://127.0.0.1")
            with client.websocket_connect(path, headers={"host": "127.0.0.1"}) as ws:
                ws.send_text("ping")
                assert ws.receive_text() == "pong"
                await call(s, SET_STATE_TOOL, {"instance": instance, "state": {"count": 7}})
                assert ws.receive_text() == "sync"
                # Nothing changed, nothing rung: the next message is the answer to this ping.
                bad = await call(s, SET_STATE_TOOL, {"instance": instance, "state": {"nope": 1}})
                assert bad.isError
                ws.send_text("ping")
                assert ws.receive_text() == "pong"
    finally:
        if app._push_listener is not None:
            app._push_listener.close()


def test_push_refuses_bad_channels_and_foreign_hosts():
    from starlette.websockets import WebSocketDisconnect

    app = make_app(push=True)
    app._push_listener.close()
    client = TestClient(app.push_app(), base_url="http://127.0.0.1")
    with pytest.raises(WebSocketDisconnect):
        with client.websocket_connect("/anymcpapp/push/nothex", headers={"host": "127.0.0.1"}):
            pass
    with pytest.raises(WebSocketDisconnect):  # DNS rebinding
        with client.websocket_connect("/anymcpapp/push/" + "a" * 32, headers={"host": "evil.example"}):
            pass


def test_push_with_public_url_uses_the_main_app():
    app = make_app(push=True, public_url="https://tunnel.example")
    assert app._push_listener is None
    assert app._push_ws_base() == "wss://tunnel.example"
    routes = [getattr(r, "path", "") for r in app.streamable_http_app().router.routes]
    assert "/anymcpapp/push/{channel}" in routes


async def test_no_push_by_default():
    app = make_app()
    assert app._push_listener is None
    async with create_connected_server_and_client_session(app.mcp._mcp_server) as s:
        payload = (await call(s, "counter", {})).structuredContent[RESULT_KEY]
        assert "push_url" not in payload
