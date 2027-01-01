import { defineConfig } from "vite-plus";

const solidTests = ["src/lib/atom-bridge.test.ts", "src/lib/record/codeview.test.ts"];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "node",
          environment: "node",
          include: ["src/**/*.{test,spec}.ts", "src/**/*.{test,spec}.tsx", "test/**/*.test.ts"],
          exclude: ["node_modules/**", ...solidTests],
        },
      },
      {
        resolve: {
          conditions: ["browser", "development"],
        },
        ssr: {
          resolve: {
            conditions: ["browser", "development"],
          },
        },
        test: {
          name: "solid-client",
          environment: "node",
          server: {
            deps: {
              inline: ["solid-js"],
            },
          },
          include: solidTests,
        },
      },
    ],
  },
});
