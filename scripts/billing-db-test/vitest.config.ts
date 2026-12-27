import { defineConfig } from "vitest/config";
import path from "node:path";

/**
 * Runner for the ISOLATED billing database tests only: `npm run billing:db-test` (needs TEST_DATABASE_URL, a LOCAL Postgres). The normal `npm test` never runs these.
 * Every run also writes a JSON report to scripts/billing-db-test/output/ (git-ignored), and failures / CREATE DATABASE retries are appended to
 * output/diagnostics.log (see diagnostics.ts) - so a flaky run can be diagnosed afterwards.
 */
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
export default defineConfig({
  root: path.resolve(__dirname, "..", ".."),
  test: {
    environment: "node",
    include: ["scripts/billing-db-test/*.dbtest.ts"],
    setupFiles: ["scripts/billing-db-test/diagnostics.setup.ts"],
    reporters: ["default", ["json", { outputFile: path.join(__dirname, "output", `report-${stamp}.json`) }]],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
  resolve: { alias: { "@": path.resolve(__dirname, "..", "..", "src") } },
});
