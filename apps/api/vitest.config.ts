import { defineConfig } from "vitest/config"

// The integration specs share one Postgres database and reseed it, so files run one at a time.
export default defineConfig({
  test: { fileParallelism: false, testTimeout: 30_000, hookTimeout: 30_000 },
})
