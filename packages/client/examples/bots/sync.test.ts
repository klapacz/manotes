import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Path } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { sync } from "./sync";

describe("bots sync", () => {
  it.each(["relative", "~/bot", "$HOME/bot"])("rejects a non-absolute Path %s", async (path) => {
    const records = [{ title: "Bot", path, markdown: "# Bot" }];

    const error = await Effect.runPromise(
      sync(records, Effect.die("Unexpected confirmation")).pipe(
        Effect.flip,
        Effect.scoped,
        Effect.provide(NodeServices.layer),
      ),
    );

    expect(error.message).toContain("absolute Path");
  });

  it("asks once before creating or replacing files, and skips unchanged and unset paths", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const bot = path.join(root, "new");
        const file = path.join(root, "AGENTS.md");
        yield* fs.writeFileString(file, "old");

        const records = [
          { title: "First", path: root, markdown: "# First" },
          { title: "Second", path: bot, markdown: "# Second" },
          { title: "Skipped", path: null, markdown: "" },
        ];

        yield* sync(records, Effect.succeed(false));
        expect(yield* fs.readFileString(file)).toBe("old");
        expect(yield* fs.exists(bot)).toBe(false);

        let confirmations = 0;

        const confirm = Effect.sync(() => {
          confirmations++;

          return true;
        });

        yield* sync(records, confirm);
        expect(yield* fs.readFileString(file)).toBe("# First");
        expect(yield* fs.readFileString(path.join(bot, "AGENTS.md"))).toBe("# Second");
        yield* sync(records, confirm);
        expect(confirmations).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  it("rejects duplicate paths before creating missing directories", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();

        const records = [
          { title: "First", path: path.join(root, "new", "bot"), markdown: "# First" },
          { title: "Second", path: `${root}/new/./bot`, markdown: "# Second" },
        ];

        const error = yield* Effect.flip(sync(records, Effect.die("Unexpected confirmation")));
        expect(error.message).toContain("Multiple instructions");
        expect(yield* fs.exists(path.join(root, "new"))).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });
});
