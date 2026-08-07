import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // The real package is types-only and has no runtime entry, so importing a class
      // from it fails to resolve under vitest. See tests/obsidianStub.ts.
      obsidian: fileURLToPath(new URL("./tests/obsidianStub.ts", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});
