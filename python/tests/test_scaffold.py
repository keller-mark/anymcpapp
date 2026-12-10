"""anymcpapp scaffold (the serverless templates in templates/serverless/)."""

import json
import os
import re
import shutil
import subprocess

import pytest

from anymcpapp import _scaffold as sc
from anymcpapp.__main__ import main as cli

ESM = 'export default { render({ model, el }) { el.textContent = `${model.get("count")}`; } };\n'
ENTRIES = {
    "cloudflare": ["src/worker.js", "wrangler.jsonc"],
    "aws": ["src/lambda.js", "template.yaml", "samconfig.toml"],
    "vercel": ["api/mcp.js", "vercel.json"],
    "netlify": ["netlify/functions/mcp.mjs", "netlify.toml"],
    "deno": ["main.js", "deno.json"],
    "gcp": ["index.js", ".gcloudignore"],
}


@pytest.fixture
def specs(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    (src / "counter.js").write_text(ESM)
    (src / "counter.css").write_text("button { color: red; }\n")
    (src / "counter.widget.json").write_text(json.dumps({
        "name": "counter",
        "description": "A counter.\nSecond line.",
        "esm": "./counter.js",
        "css": "./counter.css",
        "inputSchema": {"type": "object", "properties": {"count": {"type": "integer", "default": 0}}},
        "initialState": {"_private": 1},
    }))
    remote = tmp_path / "remote.widget.json"
    remote.write_text(json.dumps({"name": "remote", "esm": "npm:some-widget@1.0.0/dist/index.js", "modelContext": False}))
    return [str(src), str(remote)]


def test_targets_match_template_dirs():
    assert sc.TARGETS == sorted(ENTRIES)


@pytest.mark.parametrize("target", sorted(ENTRIES))
def test_generates_project(target, specs, tmp_path):
    out = tmp_path / f"out-{target}"
    files = sc.scaffold(target, specs, out, anymcpapp="file:../anymcpapp.tgz")
    expected = ["package.json", "README.md", ".gitignore", "src/app.js", "public/index.html",
                "widgets/counter.widget.json", "widgets/counter.js", "widgets/counter.css", "widgets/remote.widget.json",
                *ENTRIES[target]]
    for f in expected:
        assert (out / f).is_file(), f
    assert not any(f.endswith(".jinja") for f in files)

    pkg = json.loads((out / "package.json").read_text())
    assert pkg["name"] == "anymcpapp-counter"
    assert pkg["dependencies"]["anymcpapp"] == "file:../anymcpapp.tgz"
    assert pkg["scripts"]["widgets"] == "anymcpapp bundle widgets --out src/widgets.generated.js"
    for f in ("vercel.json", "deno.json"):
        if (out / f).exists():
            json.loads((out / f).read_text())

    readme = (out / "README.md").read_text()
    assert "- `counter`: A counter.\n- `remote`\n" in readme
    assert "Second line" not in readme and "{%" not in readme and "{{" not in readme
    for heading in ("## Initial deployment\n", "## Update an existing deployment\n", "## Stop an existing deployment\n"):
        assert heading in readme, heading
    # each target fills in its own deploy / update / stop steps after the shared ones
    assert re.search(r"\n4\. .+\n(.|\n)*## Connect", readme)
    assert re.search(r"## Update an existing deployment\n(.|\n)*\n4\. ", readme)
    assert re.search(r"## Stop an existing deployment\n\n1\. ", readme)
    assert 'name: "anymcpapp-counter"' in (out / "src/app.js").read_text()

    assert (out / "widgets/counter.js").read_text() == ESM
    assert json.loads((out / "widgets/counter.widget.json").read_text()) == {
        "name": "counter",
        "esm": "./counter.js",
        "description": "A counter.\nSecond line.",
        "css": "./counter.css",
        "inputSchema": {"type": "object", "properties": {"count": {"type": "integer", "default": 0}}},
        "initialState": {"_private": 1},
    }
    assert json.loads((out / "widgets/remote.widget.json").read_text()) == {
        "name": "remote", "esm": "https://cdn.jsdelivr.net/npm/some-widget@1.0.0/dist/index.js", "modelContext": False,
    }


def test_aws_template_keeps_cloudformation_substitution(specs, tmp_path):
    sc.scaffold("aws", specs, tmp_path / "aws", name="My Widget!")
    assert '!Sub "${McpFunctionUrl.FunctionUrl}mcp"' in (tmp_path / "aws/template.yaml").read_text()
    assert 'stack_name = "my-widget"' in (tmp_path / "aws/samconfig.toml").read_text()


def test_refuses_non_empty_dir(specs, tmp_path):
    out = tmp_path / "out"
    sc.scaffold("cloudflare", specs, out)
    with pytest.raises(ValueError, match="not empty"):
        sc.scaffold("cloudflare", specs, out)
    sc.scaffold("cloudflare", specs, out, force=True, name="My Widget!")
    assert '"name": "my-widget"' in (out / "wrangler.jsonc").read_text()


def test_other_specs(tmp_path):
    (tmp_path / "plot.js").write_text(ESM)
    widgets = sc.load_widgets([str(tmp_path / "plot.js"), "npm:pkg@1/dist/scatter.mjs"])
    assert [w["name"] for w in widgets] == ["plot", "scatter"]
    assert widgets[0]["esm"] == {"text": ESM} and widgets[0]["inputSchema"] == sc.ANY_OBJECT_SCHEMA
    assert widgets[1]["esm"] == {"url": "https://cdn.jsdelivr.net/npm/pkg@1/dist/scatter.mjs"}
    with pytest.raises(ValueError, match="duplicate"):
        sc.load_widgets([str(tmp_path / "plot.js"), str(tmp_path / "plot.js")])
    with pytest.raises(ValueError, match="file not found"):
        sc.load_widgets([str(tmp_path / "missing.js")])
    with pytest.raises(ValueError, match="unknown target"):
        sc.render("heroku", {})


def test_slug():
    assert sc.slug("Counter_Widget") == "counter-widget"
    assert sc.slug("--") == "anymcpapp"


def test_cli(specs, tmp_path, capsys):
    sc.main(["netlify", *specs, "--out", str(tmp_path / "n")])
    assert "npm run widgets" in capsys.readouterr().out
    with pytest.raises(SystemExit):
        sc.main(["netlify", str(tmp_path / "nope.json"), "--out", str(tmp_path / "m")])


def _jsonc(text):
    return json.loads("\n".join(line for line in text.splitlines() if not line.strip().startswith("//")))


@pytest.mark.parametrize("target", sorted(ENTRIES))
def test_stateless_by_default(target, specs, tmp_path):
    out = tmp_path / target
    sc.scaffold(target, specs, out)
    app = (out / "src/app.js").read_text()
    assert "state:" not in app and "push:" not in app
    assert "exposes no data" in (out / "README.md").read_text()
    if target == "cloudflare":
        assert "durable_objects" not in _jsonc((out / "wrangler.jsonc").read_text())
        assert "AnyMcpAppDurableObject" not in (out / "src/worker.js").read_text()


@pytest.mark.parametrize("target", sorted(ENTRIES))
def test_state_opt_in(target, specs, tmp_path):
    out = tmp_path / target
    sc.scaffold(target, specs, out, state=True)
    app = (out / "src/app.js").read_text()
    assert "push:" not in app
    readme = (out / "README.md").read_text()
    assert "Server-side state is on (`--state`)" in readme and "Views poll" in readme
    assert ("`--push`" in readme) == (target in sc.PUSH_TARGETS)
    if target == "cloudflare":
        assert "state: durableObjectStore(env.ANYMCPAPP)" in app
        assert 'from "cloudflare:workers"' in app
        cfg = _jsonc((out / "wrangler.jsonc").read_text())
        assert cfg["durable_objects"]["bindings"] == [{"name": "ANYMCPAPP", "class_name": "AnyMcpAppDurableObject"}]
        assert cfg["migrations"] == [{"tag": "v1", "new_sqlite_classes": ["AnyMcpAppDurableObject"]}]
        assert 'export { AnyMcpAppDurableObject } from "anymcpapp";' in (out / "src/worker.js").read_text()
    else:
        assert "state: memoryStore()" in app


@pytest.mark.parametrize("target", sc.PUSH_TARGETS)
def test_push_opt_in(target, specs, tmp_path):
    out = tmp_path / target
    sc.scaffold(target, specs, out, push=True)  # implies state
    app = (out / "src/app.js").read_text()
    readme = (out / "README.md").read_text()
    assert "`--state` `--push`" in readme and "WebSocket" in readme and "Views poll" not in readme
    if target == "cloudflare":
        assert "push: durableObjectPushHub(env.ANYMCPAPP)" in app and "state: durableObjectStore(env.ANYMCPAPP)" in app
        assert "durable_objects" in _jsonc((out / "wrangler.jsonc").read_text())
    else:
        assert "push: memoryPushHub()" in app and "state: memoryStore()" in app


@pytest.mark.parametrize("target", sorted(set(ENTRIES) - set(sc.PUSH_TARGETS)))
def test_push_refused_where_functions_cannot_hold_websockets(target, specs, tmp_path):
    with pytest.raises(ValueError, match="--push needs"):
        sc.scaffold(target, specs, tmp_path / target, push=True)
    assert not (tmp_path / target).exists()


def test_cli_flags(specs, tmp_path):
    sc.main(["deno", *specs, "--push", "--out", str(tmp_path / "d")])
    assert "memoryPushHub()" in (tmp_path / "d/src/app.js").read_text()
    with pytest.raises(SystemExit, match="--push needs"):
        sc.main(["vercel", *specs, "--push", "--out", str(tmp_path / "v")])


@pytest.mark.parametrize("target", sorted(ENTRIES))
def test_state_is_per_user_by_default(target, specs, tmp_path):
    out = tmp_path / target
    sc.scaffold(target, specs, out, state=True)
    app = (out / "src/app.js").read_text()
    assert "allowSharedState" not in app
    assert "anonymous callers get stateless widgets" in app and "// scope:" in app
    assert "anonymous callers\nget stateless widgets" in (out / "README.md").read_text()


@pytest.mark.parametrize("target", sorted(ENTRIES))
def test_allow_shared_state_is_opt_in_and_flagged(target, specs, tmp_path):
    out = tmp_path / target
    sc.scaffold(target, specs, out, state=True, allow_shared_state=True)
    app = (out / "src/app.js").read_text()
    assert "allowSharedState: true" in app and "WARNING: scaffolded with --allow-shared-state" in app
    assert "**WARNING: scaffolded with `--allow-shared-state`" in (out / "README.md").read_text()


def test_allow_shared_state_needs_state(specs, tmp_path):
    with pytest.raises(ValueError, match="--allow-shared-state needs --state"):
        sc.scaffold("cloudflare", specs, tmp_path / "c", allow_shared_state=True)
    with pytest.raises(SystemExit, match="--allow-shared-state needs --state"):
        sc.main(["cloudflare", *specs, "--allow-shared-state", "--out", str(tmp_path / "c2")])


@pytest.mark.parametrize("target", sorted(ENTRIES))
def test_local_state_opt_in(target, specs, tmp_path):
    out = tmp_path / target
    sc.scaffold(target, specs, out, local_state=True)
    app = (out / "src/app.js").read_text()
    assert "localState: true" in app and "state:" not in app.replace("localState:", "")
    assert "Local state is on (`--local-state`)" in (out / "README.md").read_text()
    sc.scaffold(target, specs, tmp_path / "plain")
    assert "localState" not in (tmp_path / "plain/src/app.js").read_text()


@pytest.mark.parametrize("flags", [{"state": True}, {"push": True}, {"state": True, "allow_shared_state": True}])
def test_local_state_excludes_server_state(flags, specs, tmp_path):
    with pytest.raises(ValueError, match="mutually exclusive"):
        sc.scaffold("cloudflare", specs, tmp_path / "c", local_state=True, **flags)
    with pytest.raises(SystemExit, match="mutually exclusive"):
        sc.main(["cloudflare", *specs, "--local-state", "--state", "--out", str(tmp_path / "c2")])


def test_cli_warns_about_shared_state(specs, tmp_path, capsys):
    sc.main(["cloudflare", *specs, "--push", "--allow-shared-state", "--out", str(tmp_path / "c")])
    err = capsys.readouterr().err
    assert "WARNING: --allow-shared-state makes this deployment UNSAFE" in err
    sc.main(["cloudflare", *specs, "--state", "--out", str(tmp_path / "c2")])
    err = capsys.readouterr().err
    assert "WARNING" not in err and "anonymous\n  callers get stateless widgets" in err
    sc.main(["cloudflare", *specs, "--out", str(tmp_path / "c3")])
    assert capsys.readouterr().err == ""


@pytest.mark.parametrize("target", sorted(ENTRIES))
def test_proxy_off_by_default(target, specs, tmp_path):
    sc.scaffold(target, specs, tmp_path / target)
    assert "fetchProxy" not in (tmp_path / target / "src/app.js").read_text()
    assert "scaffold again with `--proxy`" in (tmp_path / target / "README.md").read_text()


@pytest.mark.parametrize("target", sorted(ENTRIES))
@pytest.mark.parametrize("state", [False, True])
def test_proxy_opt_in(target, state, specs, tmp_path):
    out = tmp_path / target
    sc.scaffold(target, specs, out, proxy=True, state=state, push=state and target in sc.PUSH_TARGETS)
    app = (out / "src/app.js").read_text()
    max_requests, max_bytes = sc.PROXY_LIMITS[target]
    assert "FETCH_COMMAND, fetchProxy } from \"anymcpapp\";" in app
    assert f"[FETCH_COMMAND]: fetchProxy({{\n      maxRequests: {max_requests},\n      maxBytes: {max_bytes}," in app
    assert ("state:" in app) == state
    readme = (out / "README.md").read_text()
    assert "The fetch proxy is on (`--proxy`)" in readme and "open proxy" in readme
    if target == "cloudflare":
        assert max_requests < 50  # Workers Free: 50 subrequests per invocation
    node = shutil.which(os.environ.get("NODE", "node"))
    if node:  # the generated module parses (imports aren't resolved)
        subprocess.run([node, "--check", str(out / "src/app.js")], check=True)


def test_cli_proxy_flag(specs, tmp_path):
    sc.main(["aws", *specs, "--proxy", "--out", str(tmp_path / "a")])
    assert "maxBytes: 3145728" in (tmp_path / "a/src/app.js").read_text()


def test_main_cli_dispatches_scaffold(specs, tmp_path, capsys):
    cli(["scaffold", "deno", *specs, "--out", str(tmp_path / "d")])
    assert "npm run widgets" in capsys.readouterr().out
    assert (tmp_path / "d/main.js").is_file()
