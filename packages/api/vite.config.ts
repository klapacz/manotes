import { defineConfig } from "vite-plus";

export default defineConfig({
  run: {
    tasks: {
      build: {
        command: "vp pack",
        dependsOn: ["@manotes/model#build"],
      },
    },
  },
  pack: {
    entry: ["src/index.ts", "src/mcp/*.ts"],
    dts: true,
    deps: { neverBundle: true },
  },
});
