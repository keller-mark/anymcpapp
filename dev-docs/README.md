# anymcpapp developer docs

Usage docs are in the [main README](../README.md). 

## Repository layout

| path | what |
|---|---|
| `js/` | npm package `anymcpapp`: the view runtime (AnyModel over the MCP Apps bridge, AFM lifecycle, CSP-aware ESM loader), the stateless frontend-only MCP server (server-side state opt-in), and the `npx anymcpapp` CLI. `pnpm run build` also copies the runtime and `templates/` into the Python package. A pnpm workspace with `js/packages/*`. |
| `js/packages/scaffold/` | npm package `@anymcpapp/scaffold`: `anymcpapp scaffold`, deployable serverless projects rendered from `templates/serverless/` with nunjucks. `npx anymcpapp scaffold` imports it when installed and otherwise runs it with npx. |
| `js/packages/mcpb/` | npm package `@anymcpapp/mcpb`: `anymcpapp mcpb`, double-clickable `.mcpb` bundles (Node or Python server) rendered from `templates/mcpb/`. Reuses scaffold's widget loading and rendering (bundled in at build time). |
| `python/` | PyPI package `anymcpapp`: the opt-in Python server (FastMCP) that hosts anywidget classes, `anymcpapp export`, and Python ports of `anymcpapp scaffold` / `anymcpapp mcpb` (`_scaffold.py`, `_mcpb.py`; extras `scaffold` and `mcpb` add jinja2). |
| `templates/` | the Jinja templates of `anymcpapp scaffold` (`serverless/`) and `anymcpapp mcpb` (`mcpb/`), the one copy both implementations render. They stick to the syntax Jinja2 and nunjucks share (no list `+`, no `is not`). Package builds copy them in (`js/packages/*/dist/templates/`, `python/src/anymcpapp/_templates/`); from a checkout they are read in place. |
| `examples/` | example widgets, one directory each: `counter/` (used by the e2e tests), and `bar-chart/` and `todo-list/`, each published as `anymcpapp-example-<name>` on PyPI (`python/`) and npm (`exported/`) by `release.py`. See [`examples/README.md`](../examples/README.md). |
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

- `node js/dist/cli.js …` in place of `npx anymcpapp …` (after `pnpm run build`).
- `uv run --project python anymcpapp …` in place of `uvx anymcpapp …`.

## Publishing

There are two packages, both named `anymcpapp`: `js/` on npm and `python/` on PyPI. The JS
build writes the view runtime (`js/dist/anymcpapp.js`) into
`python/src/anymcpapp/static/anymcpapp.js`. That copy is gitignored, but the Python package
needs it at runtime. So **always build the JS package before building the Python one.**

### 1. Prepare the release

1. Pick a version and set it in both `js/package.json` (`"version"`) and
   `python/pyproject.toml` (`version`). Keep the two in step: the Python package ships the
   runtime from the same JS build.
2. Run the full [development](#development) checks: unit tests, typecheck, e2e.
3. Commit, then tag the commit (e.g. `git tag v0.2.0 && git push --tags`).

Before the first release, check these:
- `python/README.md` is empty, so the PyPI project page would be blank. Fill it in, or point
  `readme` in `pyproject.toml` at a file that has content.
- `js/` has no `README.md`, so the npm page would be blank. Add one: npm includes `README.md`
  from the package directory automatically.
- The repository has no `LICENSE` file. `js/package.json` declares MIT, but `pyproject.toml`
  declares no license. Add a `LICENSE` (copy it into `js/` and `python/` too, or reference it),
  and set `license = "MIT"` in `pyproject.toml`.

### 2. npm (`js/`)

```sh
cd js
pnpm install --frozen-lockfile
pnpm run build && pnpm run test && pnpm run typecheck

# Inspect the tarball: only dist/ (plus package.json/README/LICENSE) should be in it.
pnpm pack                                  # → anymcpapp-<version>.tgz
tar tzf anymcpapp-*.tgz
npx -y ./anymcpapp-*.tgz --help            # smoke-test the CLI from the tarball

npm login                                  # once per machine (needs 2FA / an automation token in CI)
pnpm publish --access public               # prepublishOnly runs `pnpm run build` again
```

- `files: ["dist"]` in `package.json` controls what ships. The `bin` (`dist/cli.js`) and the
  `exports` map (`.`, `./node`, `./adapters`, `./runtime-source`, `./runtime.js`) all point into
  `dist/`.
- `pnpm publish` refuses to run with uncommitted changes, or from a branch other than
  `main`/`master`. Override with `--no-git-checks` only if you mean to.
- Pre-releases: `pnpm publish --tag next` (with a version like `0.2.0-rc.1`), so that `latest`
  doesn't move.
- Scaffolded serverless projects depend on `^<version>` of `anymcpapp` by default, the version of
  `@anymcpapp/scaffold` (or of the Python package, for `uvx anymcpapp scaffold`). Publish to npm
  before anyone scaffolds with the new version. Otherwise `npm install` fails in the project they
  generate.
- Keep the versions of `anymcpapp`, `@anymcpapp/scaffold`, `@anymcpapp/mcpb` and the Python
  package in step: `npx anymcpapp scaffold|mcpb` runs `@anymcpapp/<tool>@<anymcpapp version>`,
  Python bundles from `@anymcpapp/mcpb` depend on `anymcpapp==<its version>` from PyPI, and
  node bundles from `uvx anymcpapp mcpb` (outside a checkout) install `anymcpapp@<its version>` from npm.
- Publish the CLI packages after `anymcpapp`: `(cd js/packages/scaffold && pnpm publish --access public)`,
  likewise `js/packages/mcpb` (pnpm turns `workspace:^` into `^<version>`).

### 3. PyPI (`python/`)

```sh
(cd js && pnpm run build)                  # refreshes python/src/anymcpapp/static/anymcpapp.js
cd python
uv run pytest
rm -rf dist && uv build                    # → dist/anymcpapp-<version>.tar.gz and .whl (uv_build backend)

# The runtime must be in both artifacts:
unzip -l dist/*.whl | grep static/anymcpapp.js
tar tzf dist/*.tar.gz | grep static/anymcpapp.js
uvx --from ./dist/anymcpapp-*-py3-none-any.whl anymcpapp --help   # smoke-test the CLI from the wheel

# Optional dry run on TestPyPI:
uv publish --publish-url https://test.pypi.org/legacy/ --token "$TEST_PYPI_TOKEN"
uvx --index-url https://test.pypi.org/simple/ --index-strategy unsafe-best-match anymcpapp --help

uv publish --token "$PYPI_TOKEN"           # or UV_PUBLISH_TOKEN; no token needed with trusted publishing in CI
```

- `uv_build` ignores `.gitignore`. It packages everything under `src/anymcpapp/`, which is how
  the gitignored `static/anymcpapp.js` ends up in the wheel. It also means a stale runtime from an
  old JS build ships silently, which is why the JS build comes first.
- PyPI won't accept the same version twice, even after you delete it. If something is wrong,
  bump the version.
- For CI, prefer [trusted publishing](https://docs.pypi.org/trusted-publishers/) (GitHub
  Actions OIDC). Then `uv publish` needs no token.

### 4. After publishing

- Check from a clean environment:
  `npx -y anymcpapp@<version> --help` and `uvx anymcpapp@<version> --help`.
- Create a GitHub release from the tag.
