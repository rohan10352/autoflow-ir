import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";
export default defineConfig({
  resolve: { alias: {
    "@autoflow/core": fileURLToPath(new URL("../../packages/core/src/index.ts", import.meta.url)),
    "@autoflow/db": fileURLToPath(new URL("../../packages/db/src/index.ts", import.meta.url)),
    "@autoflow/engine": fileURLToPath(new URL("../../packages/engine/src/index.ts", import.meta.url)),
  } },
  test: { environment: "node", include: ["test/**/*.test.ts"], clearMocks: true },
});
