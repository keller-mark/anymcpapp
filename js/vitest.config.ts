import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: false,
    projects: [
      { extends: true, test: { name: "anymcpapp", include: ["test/**/*.test.ts"], environment: "happy-dom" } },
      // @anymcpapp/scaffold and @anymcpapp/mcpb (CLI packages: Node environment).
      { extends: true, test: { name: "packages", include: ["packages/*/test/**/*.test.ts"], environment: "node", testTimeout: 120_000 } },
    ],
  },
});
