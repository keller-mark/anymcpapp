#!/usr/bin/env bash
# Scaffold every serverless target from the examples, install it against the packed anymcpapp
# tarball, run it in the platform's local runtime/emulator, and smoke-test the MCP endpoint.
#
#   e2e/serverless/run.sh [target...]
#
# Targets: cloudflare aws vercel netlify deno gcp (stateless, the default scaffold), plus
# cloudflare-push and deno-push (scaffolded with --push: server-side state + WebSocket push; checked
# with check-endpoint.mjs and check-push.mjs).
#
# Projects are scaffolded with `anymcpapp scaffold` from js/ (@anymcpapp/scaffold), or with the Python
# package's when SCAFFOLD=python. Needs Node >= 22.12 (wrangler) and uv (SCAFFOLD=python, and SAM CLI via uvx). Nothing is deployed and no accounts
# are needed. Vercel is checked with `vercel build` + its built handlers (vercel dev needs a
# login); AWS with `sam build` + the built bundle behind an emulated Function URL (sam local
# needs Docker).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HERE="$ROOT/e2e/serverless"
WORK="${WORK:-$(mktemp -d -t anymcpapp-serverless)}"
TARGETS=("${@:-cloudflare aws vercel netlify deno gcp cloudflare-push deno-push}")
TARGETS=(${TARGETS[*]})
CHECK="node $ROOT/js/scripts/check-endpoint.mjs"
CHECK_PUSH="node $ROOT/js/scripts/check-push.mjs"
PIDS=()
cleanup() {
  for p in "${PIDS[@]:-}"; do
    [ -n "$p" ] || continue
    pkill -P "$p" 2>/dev/null || true
    kill "$p" 2>/dev/null || true
  done
}
trap cleanup EXIT

wait_http() { for _ in $(seq 1 120); do curl -s -o /dev/null "$1" && return 0; sleep 1; done; echo "timed out waiting for $1"; return 1; }
start() { local log="$1"; shift; ("$@" >"$log" 2>&1) & PIDS+=($!); }
scaffold() {
  if [ "${SCAFFOLD:-node}" = python ]; then uv run -q --project "$ROOT/python" --extra scaffold anymcpapp scaffold "$@"
  else node "$ROOT/js/dist/cli.js" scaffold "$@"; fi
}

echo "== building and packing anymcpapp (work dir: $WORK)"
(cd "$ROOT/js" && pnpm run build:all >/dev/null 2>&1 && rm -f anymcpapp-*.tgz && pnpm pack >/dev/null && cp anymcpapp-*.tgz "$WORK/anymcpapp.tgz")
WIDGETS=("$ROOT/examples/counter/exported/clicker.widget.json" "$ROOT/examples/counter/exported/counter.widget.json")

failed=()
for t in "${TARGETS[@]}"; do
  echo "== $t"
  dir="$WORK/$t"
  rm -rf "$dir"
  base="${t%-push}"
  # The push checks call the local endpoint anonymously: state needs the (unsafe, local-only) shared scope.
  flags=(); [ "$base" = "$t" ] || flags=(--push --allow-shared-state)
  scaffold "$base" "${WIDGETS[@]}" --out "$dir" --anymcpapp "file:$WORK/anymcpapp.tgz" ${flags[@]+"${flags[@]}"} >/dev/null
  (cd "$dir" && npm install --no-audit --no-fund --loglevel=error && npm run widgets) >"$WORK/$t.install.log" 2>&1
  ok=1
  case "$t" in
    cloudflare-push)
      start "$WORK/$t.log" bash -c "cd '$dir' && exec npx wrangler dev --ip 127.0.0.1 --port 8787"
      wait_http http://127.0.0.1:8787/ && $CHECK http://127.0.0.1:8787/mcp counter '{"count":2}' \
        && $CHECK_PUSH http://127.0.0.1:8787/mcp counter '{"count":7}' || ok=0 ;;
    deno-push)
      start "$WORK/$t.log" bash -c "cd '$dir' && exec npx -y deno@2 run --node-modules-dir=manual --allow-net --allow-env --allow-read main.js"
      wait_http http://127.0.0.1:8000/ && $CHECK http://127.0.0.1:8000/mcp counter '{"count":2}' \
        && $CHECK_PUSH http://127.0.0.1:8000/mcp counter '{"count":7}' || ok=0 ;;
    cloudflare)
      start "$WORK/$t.log" bash -c "cd '$dir' && exec npx wrangler dev --ip 127.0.0.1 --port 8787"
      wait_http http://127.0.0.1:8787/ && $CHECK http://127.0.0.1:8787/mcp clicker '{"count":5,"label":"taps"}' || ok=0 ;;
    gcp)
      start "$WORK/$t.log" bash -c "cd '$dir' && exec npx functions-framework --target=mcp --port=8080"
      wait_http http://127.0.0.1:8080/ && $CHECK http://127.0.0.1:8080/mcp counter '{"count":3}' || ok=0 ;;
    deno)
      # file: dependencies need a manual node_modules dir; published versions use deno.json's "auto".
      start "$WORK/$t.log" bash -c "cd '$dir' && exec npx -y deno@2 run --node-modules-dir=manual --allow-net --allow-env --allow-read main.js"
      wait_http http://127.0.0.1:8000/ && $CHECK http://127.0.0.1:8000/mcp clicker '{"label":"deno"}' || ok=0 ;;
    netlify)
      start "$WORK/$t.log" bash -c "cd '$dir' && exec npx netlify dev --offline --port 8888"
      wait_http http://127.0.0.1:8888/ && sleep 2 && $CHECK http://127.0.0.1:8888/mcp counter '{"count":9}' || ok=0 ;;
    vercel)
      mkdir -p "$dir/.vercel"
      echo '{"projectId":"_","orgId":"_","settings":{"framework":null,"buildCommand":"npm run widgets","outputDirectory":"public"}}' >"$dir/.vercel/project.json"
      (cd "$dir" && npx vercel build --yes >"$WORK/$t.build.log" 2>&1) || { tail -20 "$WORK/$t.build.log"; ok=0; }
      if [ $ok = 1 ]; then
        start "$WORK/$t.log" node "$HERE/vercel-serve.mjs" "$dir/.vercel/output/functions/api/mcp.func/api/mcp.js" "$ROOT/js/dist/adapters.js"
        wait_http http://127.0.0.1:3999/ && $CHECK http://127.0.0.1:3999/api/mcp clicker '{"count":1}' || ok=0
      fi ;;
    aws)
      (cd "$dir" && AWS_DEFAULT_REGION=us-east-1 SAM_CLI_TELEMETRY=0 uvx -p 3.12 --from aws-sam-cli sam validate --lint \
        && SAM_CLI_TELEMETRY=0 uvx -p 3.12 --from aws-sam-cli sam build) >"$WORK/$t.build.log" 2>&1 || { tail -20 "$WORK/$t.build.log"; ok=0; }
      if [ $ok = 1 ]; then
        start "$WORK/$t.log" node "$HERE/lambda-serve.mjs" "$dir/.aws-sam/build/McpFunction/lambda.mjs"
        wait_http http://127.0.0.1:3998/ && $CHECK http://127.0.0.1:3998/mcp counter '{"count":4}' || ok=0
      fi ;;
    *) echo "unknown target $t"; ok=0 ;;
  esac
  cleanup; PIDS=()
  [ $ok = 1 ] || { failed+=("$t"); tail -20 "$WORK/$t.log" 2>/dev/null || true; }
done

if [ ${#failed[@]} -gt 0 ]; then echo "FAILED: ${failed[*]}"; exit 1; fi
echo "all passed: ${TARGETS[*]}"
