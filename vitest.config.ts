import { defineConfig } from "vitest/config";

import { zkirV3 } from "./vite.config.js";

export default defineConfig({
  resolve: { alias: [zkirV3] },
  test: { include: ["test/**/*.test.ts"], testTimeout: 120_000, pool: "forks" },
});
