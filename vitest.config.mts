import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Pure logic only — no Obsidian runtime. Modules under test import Obsidian
    // types with `import type`, which is erased at transform time.
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});
