import * as Api from "@manotes/api";
import type { McpRelay } from "@manotes/api/mcp/relay";
import type { Manotes } from "@manotes/client";
import * as Model from "@manotes/model";
import { Console, Effect, FileSystem, Match, Option, Path, Predicate, Schema } from "effect";
import { BotSetup } from "./setup.ts";

const expr = Model.makeTargetFilterExpr;

export const listInstructions = Effect.fn("Bots.listInstructions")(function* (
  manotes: typeof Manotes.Service.Service,
  target: McpRelay.Target,
) {
  const definitions = yield* BotSetup.run(manotes, BotSetup.Mode.Lookup({ target }));
  const archived = Model.RecordId.make("builtin:archived");
  const kind = Model.PropValue.cases.enum.make({ val: definitions.instructions });

  const records = yield* manotes.atomic({
    target,
    input: {
      filter: [
        expr.cmp({ val: ["_tag", "=", "note"] }),
        expr.cmp({
          val: [["prop", archived], "=", Model.PropValue.cases.bool.make({ val: false })],
        }),
        expr.cmp({ val: [["prop", definitions.kind], "=", kind] }),
      ],
    },
    output: Schema.Array(Api.Record),
    run: (api, options) => api.list(options),
  });

  return yield* Effect.forEach(records, (record) => {
    const title = record.title ?? record.id;
    const group = record.props.groups.find((group) => group.ruleId === definitions.rule);

    if (group?.status !== "Matching") {
      return Effect.fail(new Error(`Missing Instructions group on ${title}.`));
    }

    const bot = group.props.find((entry) => entry.propId === definitions.botLink)?.value.state;
    const path = group.props.find((entry) => entry.propId === definitions.path)?.value.state;

    if (!Predicate.isTagged(bot, "Valid") || !Model.PropValue.guards.link(bot.value)) {
      return Effect.fail(new Error(`Missing or invalid Bot link on ${title}.`));
    }

    return Match.value(path).pipe(
      Match.when({ _tag: "Unset" }, () => {
        return Effect.succeed({ botId: bot.value.val, title, path: null, markdown: "" });
      }),
      Match.when({ _tag: "Valid", value: Model.PropValue.guards.text }, ({ value }) => {
        return Effect.succeed({
          botId: bot.value.val,
          title,
          path: value.val,
          markdown: record.markdown,
        });
      }),
      Match.orElse(() => Effect.fail(new Error(`Invalid Path on ${title}.`))),
    );
  });
});

type Instructions = Effect.Success<ReturnType<typeof listInstructions>>[number];

export const sync = Effect.fn("Bots.sync")(function* <E, R>(
  instructions: readonly Instructions[],
  confirm: Effect.Effect<boolean, E, R>,
  botId: Option.Option<Model.RecordId>,
) {
  const selected = Option.isSome(botId)
    ? [yield* selectBot(instructions, botId.value)]
    : instructions;

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const targets = new Set<string>();
  const writes: Array<{ file: string; markdown: string }> = [];

  for (const item of selected) {
    if (item.path === null) {
      yield* Console.log(`Skip ${item.title} (no Path)`);
      continue;
    }

    if (!path.isAbsolute(item.path)) {
      return yield* Effect.fail(new Error(`Expected an absolute Path, found "${item.path}".`));
    }

    const file = path.join(item.path, "AGENTS.md");

    if (targets.has(file)) {
      return yield* Effect.fail(new Error(`Multiple instructions target ${file}.`));
    }

    targets.add(file);

    const existing = yield* fs
      .lstat(file)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));

    if (existing) {
      if (existing.type !== "File") {
        return yield* Effect.fail(new Error(`Not a regular file: ${file}`));
      }

      const current = yield* fs.readFileString(file);

      if (current === item.markdown) continue;
    }

    yield* Console.log(`${existing ? "Update" : "Create"} ${file} (${item.title})`);
    writes.push({ file, markdown: item.markdown });
  }

  if (!writes.length) return yield* Console.log("No files to update.");

  const approved = yield* confirm;

  if (!approved) return yield* Console.log("Cancelled.");

  for (const { file, markdown } of writes) {
    const directory = path.dirname(file);
    yield* fs.makeDirectory(directory, { recursive: true });
    const temp = yield* fs.makeTempDirectoryScoped({ directory, prefix: ".bots-" });
    const staged = path.join(temp, "AGENTS.md");
    yield* fs.writeFileString(staged, markdown, { mode: 0o600 });
    yield* fs.rename(staged, file);
    yield* Console.log(`Wrote ${file}`);
  }
});

const selectBot = Effect.fnUntraced(function* (
  instructions: readonly Instructions[],
  botId: Model.RecordId,
) {
  const matches = instructions.filter((item) => item.botId === botId);
  const [selected] = matches;

  if (!selected || matches.length !== 1) {
    return yield* Effect.fail(
      new Error(`Expected one Instructions page for bot ${botId}, found ${matches.length}.`),
    );
  }

  if (selected.path === null) {
    return yield* Effect.fail(new Error(`Missing Path for bot ${botId}.`));
  }

  // Check for collisions before excluding the other bots from sync.
  const path = yield* Path.Path;
  const file = path.join(selected.path, "AGENTS.md");

  for (const other of instructions) {
    if (other === selected || other.path === null) continue;

    if (path.join(other.path, "AGENTS.md") === file) {
      return yield* Effect.fail(new Error(`Multiple instructions target ${file}.`));
    }
  }

  return selected;
});
