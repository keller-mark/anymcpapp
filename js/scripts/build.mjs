// Builds everything in dist/ and copies the view runtime and the scaffold / mcpb templates into the
// Python package (packages/* are built by their own `build` scripts: pnpm -r run build).
import { build } from "esbuild";
import { copyFileSync, cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const common = { bundle: true, format: "esm", target: "es2022", logLevel: "info" };

// 1. View runtime (browser): inlined into every UI resource by the npx and Python servers.
await build({ ...common, entryPoints: ["src/main.ts"], outfile: "dist/anymcpapp.js", platform: "browser", minify: true });
const runtime = readFileSync("dist/anymcpapp.js", "utf-8");
writeFileSync("dist/runtime-source.js", `export default ${JSON.stringify(runtime)};\n`);
writeFileSync("dist/runtime-source.d.ts", "declare const runtimeJs: string;\nexport default runtimeJs;\n");
mkdirSync("../python/src/anymcpapp/static", { recursive: true });
copyFileSync("dist/anymcpapp.js", "../python/src/anymcpapp/static/anymcpapp.js");
// The Jinja templates of `anymcpapp scaffold` / `anymcpapp mcpb`, for the wheel (a checkout reads ../templates).
rmSync("../python/src/anymcpapp/_templates", { recursive: true, force: true });
cpSync("../templates", "../python/src/anymcpapp/_templates", { recursive: true });

// 2. Server library (platform-neutral) and Node helpers; dependencies stay external.
await build({ ...common, entryPoints: ["src/server/index.ts"], outfile: "dist/index.js", platform: "neutral", packages: "external" });
await build({ ...common, entryPoints: ["src/server/adapters.ts"], outfile: "dist/adapters.js", platform: "neutral", packages: "external" });
await build({ ...common, entryPoints: ["src/server/node.ts"], outfile: "dist/node.js", platform: "node", packages: "external" });

// 3. CLI.
await build({
  ...common,
  entryPoints: ["src/server/cli.ts"],
  outfile: "dist/cli.js",
  platform: "node",
  packages: "external",
  banner: { js: "#!/usr/bin/env node" },
});
