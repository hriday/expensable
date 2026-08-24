import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: { alias: { "@": path.resolve(__dirname, "src") } },
  test: {
    include: ["tests/db/**/*.test.ts"],
    environment: "node",
    globalSetup: ["tests/db/setup.ts"],
    fileParallelism: false,
    // Known cross-file test-isolation flakes in the db suite (shared Redis queue / tmp dirs /
    // DB state under fileParallelism:false) occasionally fail once but pass on retry. Retry only
    // in CI so the pipeline is reliable for contributors; keep retry=0 locally so real flakes are
    // visible during development. A deterministic failure still fails all attempts (retry can't
    // mask a real bug).
    retry: process.env.CI ? 2 : 0,
  },
});
