import { defineConfig } from "vite-plus";

export default defineConfig({
  run: {
    tasks: {
      build: {
        command: "vp pack",
        dependsOn: ["@manotes/api#build"],
      },
    },
  },
  pack: {
    entry: ["src/manotes.ts", "src/config.ts", "src/relay.ts"],
    dts: true,
    deps: { neverBundle: true },
  },
});
