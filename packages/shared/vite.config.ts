import { defineConfig } from "vite-plus";

export default defineConfig({
  run: {
    tasks: {
      build: {
        command: "vp pack",
        dependsOn: ["@manotes/api#build", "@manotes/effect-qb-sqlite#build"],
      },
    },
  },
  pack: {
    entry: ["src/**/*.ts", "!src/**/*.test.ts", "!src/**/*.internal.ts"],
    dts: true,
    exports: true,
    deps: { neverBundle: true },
  },
});
