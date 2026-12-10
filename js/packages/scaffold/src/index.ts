/**
 * `npx anymcpapp scaffold` (or `npx @anymcpapp/scaffold`): generate a deployable serverless project
 * that serves anymcpapp widgets.
 *
 * A port of the Python package's `anymcpapp._scaffold` (`uvx --from 'anymcpapp[scaffold]' anymcpapp
 * scaffold`): keep the two in sync. Both render the same templates (`templates/serverless/` in the
 * anymcpapp repository); test/parity.test.ts checks that they write the same files.
 */
import { existsSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { render, templatesDir, VERSION } from "./templates.ts";
import { loadWidgets, slug, widgetFiles, writeFiles } from "./widgets.ts";

export { loadWidgets, slug, toolName, widgetFiles, writeFiles, ANY_OBJECT_SCHEMA, type Source, type Widget } from "./widgets.ts";
export { pyJson, render, templatesDir, VERSION } from "./templates.ts";

/** The directories in `templates/serverless/` (cloudflare, aws, vercel, netlify, deno, gcp). */
export const TARGETS: string[] = readdirSync(templatesDir("serverless"), { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith("_"))
  .map((d) => d.name)
  .sort();

/**
 * Targets whose functions can hold WebSockets on the free tier (Cloudflare: Durable Objects; Deno
 * Deploy: Deno.upgradeWebSocket + app-wide BroadcastChannel). Lambda, Vercel, Netlify and Cloud Run
 * functions can't, so views there poll.
 */
export const PUSH_TARGETS = ["cloudflare", "deno"];

const MIB = 1024 * 1024;
/**
 * Fetch proxy budget per call (= per function invocation): subrequests, and bytes of bodies before
 * base64 (+33%) and JSON. Cloudflare Workers Free allows 50 subrequests per invocation; AWS Lambda
 * and Netlify cap responses at 6 MB, Vercel at 4.5 MB.
 */
export const PROXY_LIMITS: Record<string, [maxRequests: number, maxBytes: number]> = {
  cloudflare: [40, 8 * MIB],
  deno: [64, 8 * MIB],
  gcp: [64, 8 * MIB],
  aws: [64, 3 * MIB],
  netlify: [64, 3 * MIB],
  vercel: [64, 2 * MIB],
};

export const SHARED_STATE_WARNING = `\
WARNING: --allow-shared-state makes this deployment UNSAFE for more than one user.
  Every anonymous caller of the endpoint shares one widget-state scope: anyone who can reach it and
  holds a widget's instance id can read and change that widget, so one user's widget state can leak
  into another user's chat session. Use it only for local testing or an endpoint that only you can
  reach. To serve several users, drop the flag and add authentication or a per-user \`scope\` in
  src/app.js (see the anymcpapp USAGE).`;

export const STATE_SCOPE_NOTE = `\
Note: server-side state is stored per user, and this endpoint has no authentication, so anonymous
  callers get stateless widgets until you add authentication or a per-user \`scope\` in src/app.js
  (see the anymcpapp USAGE). Never use a value several users share as the scope.`;

/** The anymcpapp release matching this one (the packages share version numbers). */
export const defaultAnymcpappSpec = () => `^${VERSION}`;

export interface ScaffoldOptions {
  /** Project / function / worker name (default anymcpapp-<first widget>). */
  name?: string;
  /** Version spec of the anymcpapp npm dependency. */
  anymcpapp?: string;
  /** Write into a non-empty directory. */
  force?: boolean;
  state?: boolean;
  push?: boolean;
  proxy?: boolean;
  allowSharedState?: boolean;
  localState?: boolean;
}

/** Render `serverless/_common` then `serverless/<target>`: output path -> content. */
export function renderTarget(target: string, context: Record<string, unknown>): Record<string, string> {
  if (!TARGETS.includes(target)) {
    throw new Error(`unknown target '${target}' (choose from ${TARGETS.join(", ")})`);
  }
  return render("serverless", ["_common", target], context);
}

/** Write a project for `target` serving the widgets `specs` into `out`: the files written. */
export async function scaffold(target: string, specs: string[], out: string, opts: ScaffoldOptions = {}): Promise<Record<string, string>> {
  const { state = false, push = false, proxy = false, allowSharedState = false, localState = false } = opts;
  if (localState && (state || push || allowSharedState)) {
    throw new Error(
      "--local-state is mutually exclusive with --state, --push and --allow-shared-state " +
        "(pick browser-local or server-side state)",
    );
  }
  if (allowSharedState && !(state || push)) throw new Error("--allow-shared-state needs --state (or --push)");
  if (push && !PUSH_TARGETS.includes(target)) {
    throw new Error(
      `--push needs a platform whose functions can hold WebSockets (${PUSH_TARGETS.join(", ")}); ` +
        `on ${target}, use --state alone (views poll)`,
    );
  }
  const widgets = await loadWidgets(specs);
  if (existsSync(out) && readdirSync(out).length && !opts.force) {
    throw new Error(`${out} is not empty (pass --force to write into it anyway)`);
  }
  const limits = PROXY_LIMITS[target] ?? [0, 0];
  const context = {
    name: slug(opts.name || `anymcpapp-${widgets[0].name}`),
    anymcpapp: opts.anymcpapp || defaultAnymcpappSpec(),
    widgets: widgets.map((w) => ({ name: w.name, summary: (w.description || "").split("\n")[0] })),
    target,
    state: state || push,
    push,
    allow_shared_state: allowSharedState,
    local_state: localState,
    push_targets: PUSH_TARGETS,
    proxy,
    proxy_limits: {
      max_requests: limits[0],
      max_bytes: limits[1],
      max_bytes_label: `${Math.floor(limits[1] / MIB)} MiB`,
    },
  };
  const files = { ...renderTarget(target, context), ...widgetFiles(widgets) };
  writeFiles(out, files);
  return files;
}

export const USAGE = `usage: anymcpapp scaffold [-h] [--out OUT] [--name NAME] [--anymcpapp ANYMCPAPP] [--state] [--push]
                          [--allow-shared-state] [--local-state] [--proxy] [--force]
                          {${TARGETS.join(",")}} widgets [widgets ...]

Generate a deployable serverless project for anymcpapp widgets.

positional arguments:
  {${TARGETS.join(",")}}
  widgets               *.widget.json, a directory of them, a widgets.json index (path or URL), an AFM .js
                        file or URL, or npm:pkg/file.js

options:
  -h, --help            show this help message and exit
  --out OUT             output directory (default anymcpapp-<target>)
  --name NAME           project / function / worker name (default anymcpapp-<first widget>)
  --anymcpapp ANYMCPAPP
                        version spec of the anymcpapp npm dependency
  --state               server-side state: the model changes displayed widgets in place (views poll)
  --push                with --state (implied): views wait for a WebSocket ring instead of polling
                        (${PUSH_TARGETS.join(", ")} only)
  --allow-shared-state  UNSAFE for more than one user. With --state/--push: anonymous callers share one
                        widget-state scope, so anyone holding a widget's instance id can read and change
                        it. Without it, anonymous callers get stateless widgets. Only for local testing
                        or an endpoint only you can reach
  --local-state         keep each widget's state in the user's browser (localStorage, under its instance
                        id) so it survives a page reload; nothing is stored server-side. Not with
                        --state/--push
  --proxy               fetch proxy: views can have the function fetch URLs their CSP blocks
                        (experimental.invoke("anymcpapp_fetch", ...))
  --force               write into a non-empty directory
`;

/** The command line: `anymcpapp scaffold <target> <widget...> [options]`. Returns the exit code. */
export async function main(argv: string[]): Promise<number> {
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        out: { type: "string" },
        name: { type: "string" },
        anymcpapp: { type: "string" },
        state: { type: "boolean", default: false },
        push: { type: "boolean", default: false },
        "allow-shared-state": { type: "boolean", default: false },
        "local-state": { type: "boolean", default: false },
        proxy: { type: "boolean", default: false },
        force: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (e) {
    console.error(`${USAGE}\nerror: ${e instanceof Error ? e.message : e}`);
    return 2;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const [target, ...specs] = positionals;
  if (!target || !specs.length) {
    console.error(`${USAGE}\nerror: the following arguments are required: target, widgets`);
    return 2;
  }
  if (!TARGETS.includes(target)) {
    console.error(`${USAGE}\nerror: argument target: invalid choice: '${target}' (choose from ${TARGETS.join(", ")})`);
    return 2;
  }
  const out = resolve(values.out || `anymcpapp-${target}`);
  try {
    await scaffold(target, specs, out, {
      name: values.name,
      anymcpapp: values.anymcpapp,
      force: values.force,
      state: values.state,
      push: values.push,
      proxy: values.proxy,
      allowSharedState: values["allow-shared-state"],
      localState: values["local-state"],
    });
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : e}`);
    return 1;
  }
  if (values["allow-shared-state"]) console.error(SHARED_STATE_WARNING + "\n");
  else if (values.state || values.push) console.error(STATE_SCOPE_NOTE + "\n");
  console.log(`Wrote ${out}\n\nNext:\n  cd ${out}\n  npm install && npm run widgets\n\nThen see README.md there to deploy.`);
  return 0;
}
