// Builds a CLI subpackage (packages/scaffold, packages/mcpb) from its working directory:
//   node ../../scripts/build-package.mjs <templates>
// dist/index.js (the API and `main`), dist/cli.js (the bin) and dist/templates/ (a copy of the
// repository's templates/<templates>/, which the Python package renders too).
import { build } from "esbuild";
import { chmodSync, cpSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const kind = process.argv[2];
if (!kind) throw new Error("usage: build-package.mjs <templates kind>");
rmSync("dist", { recursive: true, force: true });
await build({
  entryPoints: ["src/index.ts"],
  outfile: "dist/index.js",
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node20",
  packages: "external",
  logLevel: "info",
});
writeFileSync(
  "dist/cli.js",
  '#!/usr/bin/env node\nimport { main } from "./index.js";\n\nprocess.exitCode = await main(process.argv.slice(2));\n',
);
chmodSync("dist/cli.js", 0o755);
cpSync(fileURLToPath(new URL(`../../templates/${kind}`, import.meta.url)), "dist/templates", { recursive: true });
