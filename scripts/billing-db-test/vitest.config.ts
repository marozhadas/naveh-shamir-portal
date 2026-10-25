import { defineConfig } from "vitest/config";
import path from "node:path";

/** Runner for the ISOLATED billing database tests only: `npm run billing:db-test` (needs TEST_DATABASE_URL, a LOCAL Postgres). The normal `npm test` never runs these. */
export default defineConfig({
  root: path.resolve(__dirname, "..", ".."),
  test: {
    environment: "node",
    include: ["scripts/billing-db-test/*.dbtest.ts"],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
  resolve: { alias: { "@": path.resolve(__dirname, "..", "..", "src") } },
});
