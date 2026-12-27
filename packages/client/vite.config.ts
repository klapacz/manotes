import { defineConfig } from "vite-plus";

export default defineConfig({
  run: {
    tasks: {
      build: {
        command: "vp pack",
        dependsOn: ["@manotes/shared#build"],
      },
    },
  },
  pack: {
    entry: ["src/config.ts", "src/relay.ts"],
    dts: true,
    deps: { neverBundle: true },
  },
});
