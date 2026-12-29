import { isAbsolute } from "node:path";
import { NodeCrypto, NodeRuntime, NodeServices } from "@effect/platform-node";
import { Manotes } from "@manotes/client";
import { ClientRelay } from "@manotes/client/relay";
import { RecordId } from "@manotes/model";
import { Console, Effect, Schema } from "effect";
import { Argument, Command, Flag, GlobalFlag, Primitive, Prompt } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { createBot } from "./new.ts";
import { BotSetup } from "./setup.ts";
import { listInstructions, sync } from "./sync.ts";

const Graph = GlobalFlag.Setting("graph")({
  flag: Flag.String("graph").pipe(
    Flag.withDefault("manotes"),
    Flag.withDescription("Saved Manotes graph. Defaults to manotes."),
  ),
});

const setupCommand = Command.make(
  "setup",
  {},
  Effect.fn("Bots.setup")(function* () {
    const { manotes } = yield* connect;
    yield* BotSetup.run(manotes, BotSetup.Mode.Setup());
    yield* Console.log("Bot setup complete.");
  }),
).pipe(Command.withDescription("Create missing bot definitions and validate existing ones."));

const newCommand = Command.make(
  "new",
  {
    name: Argument.String("name").pipe(Argument.withSchema(Schema.Trim.check(Schema.isNonEmpty()))),
    path: Flag.String("path").pipe(
      Flag.filter(isAbsolute, () => "Expected an absolute directory path."),
      Flag.withDescription("Absolute directory for AGENTS.md. Sync creates it if missing."),
    ),
  },
  Effect.fn("Bots.new")(function* ({ name, path }) {
    yield* Primitive.Path("directory").parse(path);
    const { graph, manotes } = yield* connect;

    const definitions = yield* BotSetup.run(
      manotes,
      BotSetup.Mode.Lookup({ target: ClientRelay.targets.client }),
    );

    const botId = yield* manotes.atomic({
      run: createBot,
      input: { definitions, name, path, graph },
      output: RecordId,
    });

    yield* Console.log(
      `Created ${name} (Bot ID ${botId}) and its instructions. Pending in Review.`,
    );
  }),
).pipe(Command.withDescription("Create a bot and its instructions in Manotes."));

const syncCommand = Command.make(
  "sync",
  {
    target: Flag.Literals("target", ["main", "client"]).pipe(
      Flag.withDescription(
        "Main reads merged changes only. Client also includes this client's pending edits.",
      ),
    ),
    bot: Flag.String("bot").pipe(
      Flag.withSchema(RecordId),
      Flag.withDescription("Sync only the bot with this Bot page ID. Omit to sync all bots."),
      Flag.optional,
    ),
    yes: Flag.Boolean("yes").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Apply all changes without prompting."),
    ),
  },
  Effect.fn("Bots.syncCommand")(function* ({ target, bot, yes }) {
    const { manotes } = yield* connect;
    const instructions = yield* listInstructions(manotes, ClientRelay.targets[target]);

    yield* sync(instructions, yes ? Effect.succeed(true) : confirm(target), bot);
  }),
).pipe(Command.withDescription("Sync instructions from the selected target to AGENTS.md."));

const connect = Effect.gen(function* () {
  const graph = yield* Graph;
  const manotes = yield* Manotes.Service.make({ graph });

  return { graph, manotes };
});

const confirm = Effect.fnUntraced(function* (target: "main" | "client") {
  if (!process.stdin.isTTY) {
    return yield* Effect.fail(new Error("Run interactively to confirm, or use --yes."));
  }

  const pending = target === "client" ? ", including pending edits" : "";
  const message = `Write these files from ${target}${pending}?`;

  return yield* Prompt.run(Prompt.Confirm({ message, initial: false }));
});

const bots = Command.make("bots").pipe(
  Command.withSubcommands([setupCommand, newCommand, syncCommand]),
  Command.withGlobalFlags([Graph]),
);

NodeRuntime.runMain(
  Command.run(bots, { version: "0.0.0" }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    Effect.provide(NodeCrypto.layer),
    Effect.provide(FetchHttpClient.layer),
  ),
);
