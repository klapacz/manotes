import { NodeServices } from "@effect/platform-node";
import { RecordId } from "@manotes/model";
import { Effect, FileSystem, Option, Path } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { sync } from "./sync";

describe("bots sync", () => {
  it.each(["relative", "~/bot", "$HOME/bot"])("rejects a non-absolute Path %s", async (path) => {
    const records = [{ botId: RecordId.make("bot"), title: "Bot", path, markdown: "# Bot" }];

    const error = await Effect.runPromise(
      sync(records, Effect.die("Unexpected confirmation"), Option.none()).pipe(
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
          { botId: RecordId.make("first"), title: "First", path: root, markdown: "# First" },
          { botId: RecordId.make("second"), title: "Second", path: bot, markdown: "# Second" },
          { botId: RecordId.make("skipped"), title: "Skipped", path: null, markdown: "" },
        ];

        yield* sync(records, Effect.succeed(false), Option.none());
        expect(yield* fs.readFileString(file)).toBe("old");
        expect(yield* fs.exists(bot)).toBe(false);

        let confirmations = 0;

        const confirm = Effect.sync(() => {
          confirmations++;

          return true;
        });

        yield* sync(records, confirm, Option.none());
        expect(yield* fs.readFileString(file)).toBe("# First");
        expect(yield* fs.readFileString(path.join(bot, "AGENTS.md"))).toBe("# Second");
        yield* sync(records, confirm, Option.none());
        expect(confirmations).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  it("syncs only the requested Bot ID and rejects missing or ambiguous matches", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const first = { botId: RecordId.make("a"), title: "Same", path: root, markdown: "# First" };

        const second = {
          botId: RecordId.make("b"),
          title: "Same",
          path: path.join(root, "other"),
          markdown: "# Second",
        };

        const confirm = Effect.die("Unexpected confirmation");

        yield* Effect.flip(sync([first], confirm, Option.some(RecordId.make("missing"))));
        yield* Effect.flip(
          sync([first, { ...second, botId: first.botId }], confirm, Option.some(first.botId)),
        );
        yield* Effect.flip(sync([{ ...first, path: null }], confirm, Option.some(first.botId)));
        yield* Effect.flip(
          sync([first, { ...second, path: root }], confirm, Option.some(first.botId)),
        );

        yield* sync([first, second], Effect.succeed(true), Option.some(second.botId));
        expect(yield* fs.exists(path.join(root, "AGENTS.md"))).toBe(false);
        expect(yield* fs.readFileString(path.join(second.path, "AGENTS.md"))).toBe("# Second");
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
          {
            botId: RecordId.make("first"),
            title: "First",
            path: path.join(root, "new", "bot"),
            markdown: "# First",
          },
          {
            botId: RecordId.make("second"),
            title: "Second",
            path: `${root}/new/./bot`,
            markdown: "# Second",
          },
        ];

        const error = yield* Effect.flip(
          sync(records, Effect.die("Unexpected confirmation"), Option.none()),
        );

        expect(error.message).toContain("Multiple instructions");
        expect(yield* fs.exists(path.join(root, "new"))).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });
});
