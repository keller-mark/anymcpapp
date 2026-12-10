# anymcpapp developer docs

Usage docs are in the [main README](../README.md). 

## Repository layout

| path | what |
|---|---|
| `js/` | npm package `anymcpapp`: the view runtime (AnyModel over the MCP Apps bridge, AFM lifecycle, CSP-aware ESM loader), the stateless frontend-only MCP server (server-side state opt-in), and the `npx anymcpapp` CLI. `pnpm run build` also copies the runtime and `templates/` into the Python package. A pnpm workspace with `js/packages/*`. |
| `js/packages/scaffold/` | npm package `@anymcpapp/scaffold`: `anymcpapp scaffold`, deployable serverless projects rendered from `templates/serverless/` with nunjucks. `npx anymcpapp scaffold` imports it when installed and otherwise runs it with npx. |
| `js/packages/mcpb/` | npm package `@anymcpapp/mcpb`: `anymcpapp mcpb`, double-clickable `.mcpb` bundles (Node or Python server) rendered from `templates/mcpb/`. Reuses scaffold's widget loading and rendering (bundled in at build time). |
| `python/` | PyPI package `anymcpapp`: the opt-in Python server (FastMCP) that hosts anywidget classes, `anymcpapp export`, and Python ports of `anymcpapp scaffold` / `anymcpapp mcpb` (`_scaffold.py`, `_mcpb.py`). |
| `templates/` | the Jinja templates of `anymcpapp scaffold` (`serverless/`) and `anymcpapp mcpb` (`mcpb/`), the one copy both implementations render. They stick to the syntax Jinja2 and nunjucks share (no list `+`, no `is not`). Package builds copy them in (`js/packages/*/dist/templates/`, `python/src/anymcpapp/_templates/`); from a checkout they are read in place. |
| `examples/` | example widgets, one directory each: `counter/` (used by the e2e tests and USAGE.md); `bar-chart/`, `todo-list/` and `vitessce/`, plain anywidget packages with no anymcpapp dependency, whose READMEs walk through the local workflow; and `published-counter/`, published as `anymcpapp-example-counter` on PyPI (`python/`) and npm (`npm/`) by `release.py`. See [`examples/README.md`](../examples/README.md). |
| `e2e/` | end-to-end tests: `run.py` (npx, static-site and Python servers + runtime in Chromium/Firefox/WebKit under Claude's and the spec's CSP) and `serverless/run.sh` (every scaffold target in its platform's local runtime). |

## Development

Requires Node.js 24 or later (with pnpm) and [uv](https://docs.astral.sh/uv/). The commands
below use whichever `node` is first on your `PATH`.

```sh
(cd js && pnpm install && pnpm run build:all && pnpm run test && pnpm run typecheck)   # test: packages/* too, incl. parity with Python (needs uv)
(cd python && uv run pytest)   # incl. scaffold, and mcpb (builds + runs .mcpb bundles; needs the JS build)
uv run -p 3.12 e2e/run.py   # needs the JS build
e2e/serverless/run.sh   # scaffold + run every serverless target locally (incl. cloudflare-push, deno-push)
node js/scripts/check-endpoint.mjs https://<deployment>/mcp       # smoke-test a real deployment
node js/scripts/check-push.mjs https://<deployment>/mcp <widget>   # smoke-test WebSocket push (state + push)
node js/scripts/check-stdio.mjs -- node unpacked-bundle/server/index.mjs   # smoke-test a stdio server
```

Running from a checkout instead of the published packages:

- `node js/dist/cli.js …` in place of `npx anymcpapp …` (after `pnpm run build:all`; `scaffold` and
  `mcpb` run the workspace's `js/packages/*/dist`).
- `uv run --project python anymcpapp …` in place of `uvx anymcpapp …`.

## Publishing

There are four packages, all released with the same version:

| package | directory | registry |
|---|---|---|
| `anymcpapp` | `js/` | npm |
| `@anymcpapp/scaffold` | `js/packages/scaffold/` | npm |
| `@anymcpapp/mcpb` | `js/packages/mcpb/` | npm |
| `anymcpapp` | `python/` | PyPI |

The versions must match, because the packages find each other by version:
- `npx anymcpapp scaffold|mcpb` runs `@anymcpapp/<tool>@<anymcpapp version>` with npx when it isn't
  installed next to anymcpapp.
- Scaffolded projects depend on `anymcpapp@^<version>`, using the version of `@anymcpapp/scaffold`
  or of the Python package.
- Python bundles from `@anymcpapp/mcpb` depend on `anymcpapp==<its version>` from PyPI.
- Node bundles from `uvx anymcpapp mcpb` (outside a checkout) install `anymcpapp@<its version>` from npm.

The JS build (`js/`, `pnpm run build`) writes two things into the Python package: the view runtime
(`python/src/anymcpapp/static/anymcpapp.js`) and a copy of `templates/`
(`python/src/anymcpapp/_templates/`). Both copies are gitignored, but the wheel needs them. So
**always build the JS package before building the Python one.** The CLI packages copy
`templates/<kind>/` into their own `dist/templates/` when they build.

Publish in this order:
1. npm `anymcpapp`.
2. `@anymcpapp/scaffold` and `@anymcpapp/mcpb`, which depend on or point at `anymcpapp`.
3. PyPI.

Until all four are out, a mix of old and new versions can be installed together, and things that
look each other up by version fail. For example, `npx anymcpapp scaffold` fails before the CLI
packages are published, and Python bundles from `@anymcpapp/mcpb` fail to install before PyPI is.

### 1. Prepare the release

1. Pick a version and set it in all four places: `js/package.json`,
   `js/packages/scaffold/package.json`, `js/packages/mcpb/package.json` (`"version"`), and
   `python/pyproject.toml` (`version`). Also update `VERSION` in `js/src/server/server.ts` and the
   `App` version in `js/src/main.ts`.
2. Run the full [development](#development) checks: unit tests (including the JS↔Python parity
   tests, which need uv), typecheck, e2e.
3. Commit, then tag the commit (e.g. `git tag v0.2.0 && git push --tags`).

Before the first release, check these:
- `python/README.md` is empty, so the PyPI project page would be blank. Fill it in, or point
  `readme` in `pyproject.toml` at a file that has content.
- `js/`, `js/packages/scaffold/` and `js/packages/mcpb/` have no `README.md`, so their npm pages
  would be blank. Add one to each: npm includes `README.md` from the package directory
  automatically.
- `LICENSE` is only at the repository root. npm includes `LICENSE` only from the package
  directory, so copy it into `js/`, `js/packages/scaffold/` and `js/packages/mcpb/`. The
  `"license": "MIT"` field alone doesn't ship the text.

### 2. npm (`js/`, `js/packages/*`)

```sh
cd js
pnpm install --frozen-lockfile
pnpm run build:all && pnpm run test && pnpm run typecheck

# Inspect the tarballs: only dist/ (plus package.json/README/LICENSE) should be in each.
pnpm pack                                  # → anymcpapp-<version>.tgz
tar tzf anymcpapp-*.tgz
npx -y ./anymcpapp-*.tgz --help            # smoke-test the CLI from the tarball
(cd packages/scaffold && pnpm pack && tar tzf anymcpapp-scaffold-*.tgz)   # dist/templates/, incl. .gitignore.jinja
(cd packages/mcpb && pnpm pack && tar xzf anymcpapp-mcpb-*.tgz -O package/package.json | grep '"anymcpapp"')   # ^<version>, not workspace:^

npm login                                  # once per machine (needs 2FA / an automation token in CI)
pnpm publish --access public               # anymcpapp first; prepublishOnly runs `pnpm run build` again
pnpm -r --filter "./packages/*" publish --access public   # then @anymcpapp/scaffold and @anymcpapp/mcpb (each prepublishOnly builds it)
```

- `files: ["dist"]` in each `package.json` controls what ships. For `anymcpapp`, the `bin`
  (`dist/cli.js`) and the `exports` map (`.`, `./node`, `./adapters`, `./runtime-source`,
  `./runtime.js`) all point into `dist/`. For the CLI packages, the bin is
  `dist/cli.js` (`anymcpapp-scaffold`, `anymcpapp-mcpb`), `.` is `dist/index.js`, and the
  templates are `dist/templates/`.
- `pnpm -r publish` (run from `js/`) includes the workspace root (`anymcpapp`), hence the
  `--filter "./packages/*"`: without it, the root is published again, or published out of order
  (the root's devDependencies on the CLI packages make the workspace graph cyclic, so pnpm's
  topological order can't be relied on). It skips versions that are already on npm, so a dry run
  (`--dry-run --no-git-checks`) lists only what is new. pnpm rewrites `workspace:` ranges when it packs:
  `@anymcpapp/mcpb`'s `"anymcpapp": "workspace:^"` becomes `^<version>`, and the root's
  `workspace:*` devDependencies become plain versions, which consumers never install.
- The `@anymcpapp` scope must exist on npm and your account must be able to publish to it.
  Scoped packages are private by default, so `--access public` is required, at least on the
  first publish.
- `pnpm publish` refuses to run with uncommitted changes, or from a branch other than
  `main`/`master`. Override with `--no-git-checks` only if you mean to.
- Pre-releases: `pnpm publish --tag next` and `pnpm -r --filter "./packages/*" publish --tag next` (with a version like
  `0.2.0-rc.1`), so that `latest` doesn't move. The npx fallback asks for the exact version, so
  it finds pre-releases too.

### 3. PyPI (`python/`)

```sh
(cd js && pnpm run build)                  # refreshes static/anymcpapp.js and _templates/ in python/src/anymcpapp/
cd python
uv run pytest
rm -rf dist && uv build                    # → dist/anymcpapp-<version>.tar.gz and .whl (uv_build backend)

# The runtime and the templates must be in both artifacts:
unzip -l dist/*.whl | grep -E "static/anymcpapp.js|_templates/serverless/_common/src/app.js.jinja"
tar tzf dist/*.tar.gz | grep -E "static/anymcpapp.js|_templates/serverless/_common/src/app.js.jinja"
uvx --from ./dist/anymcpapp-*-py3-none-any.whl anymcpapp --help   # smoke-test the CLI from the wheel
# scaffold from the wheel, outside the checkout (inside it, templates/ would be read instead):
WHL="$PWD/$(ls dist/*.whl)" WIDGET="$PWD/../examples/counter/exported/counter.widget.json"
(cd "$(mktemp -d)" && uvx -p 3.12 --from "$WHL" anymcpapp scaffold deno "$WIDGET" --out p && ls p)

# Optional dry run on TestPyPI:
uv publish --publish-url https://test.pypi.org/legacy/ --token "$TEST_PYPI_TOKEN"
uvx --index-url https://test.pypi.org/simple/ --index-strategy unsafe-best-match anymcpapp --help

uv publish --token "$PYPI_TOKEN"           # or UV_PUBLISH_TOKEN; no token needed with trusted publishing in CI
```

- `uv_build` ignores `.gitignore`. It packages everything under `src/anymcpapp/`, which is how
  the gitignored `static/anymcpapp.js` and `_templates/` end up in the wheel. It also means a
  stale runtime or templates from an old JS build ship silently, which is why the JS build comes
  first. The tests won't catch stale templates: from a checkout they read `templates/` directly.
- PyPI won't accept the same version twice, even after you delete it. If something is wrong,
  bump the version.
- For CI, prefer [trusted publishing](https://docs.pypi.org/trusted-publishers/) (GitHub
  Actions OIDC). Then `uv publish` needs no token.

### 4. After publishing

- Check from a clean environment:
  `npx -y anymcpapp@<version> --help` and `uvx anymcpapp@<version> --help`.
- Check that the CLI packages resolve. Run these from a directory without `node_modules` so the
  npx fallback is exercised:
  - `npx -y anymcpapp@<version> scaffold deno <widget.json> --out /tmp/p`
  - `npx -y anymcpapp@<version> mcpb node <widget.json>`
  - `uvx anymcpapp@<version> scaffold deno <widget.json> --out /tmp/q`
- Create a GitHub release from the tag.
