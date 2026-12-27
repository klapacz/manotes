import { defineConfig } from "vite-plus";

export default defineConfig({
  pack: {
    entry: ["src/index.ts", "src/mcp/*.ts"],
    dts: true,
    deps: { neverBundle: true },
  },
});
