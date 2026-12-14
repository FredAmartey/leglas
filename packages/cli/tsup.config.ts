import { cpSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "tsup";

export default defineConfig({
  entry: { bin: "src/bin.ts", index: "src/index.ts" },
  format: ["esm"],
  target: "node24",
  clean: true,
  splitting: false,
  external: ["@anthropic-ai/claude-agent-sdk"],
  noExternal: [/@leglas\//],
  onSuccess: async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    cpSync(join(here, "../shell/dist"), join(here, "dist/shell"), { recursive: true });
  },
});
