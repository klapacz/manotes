import { NodeCrypto, NodeRuntime, NodeServices } from "@effect/platform-node";
import { ClientConfig } from "@manotes/client/config";
import { ClientRelay } from "@manotes/client/relay";
import * as Model from "@manotes/model";
import {
  Console,
  Effect,
  FileSystem,
  Option,
  Path,
  Record,
  Redacted,
  Schema,
  Stdio,
  Stream,
  flow,
} from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { CliUrl } from "./url";

const graphFlag = Flag.String("graph").pipe(
  Flag.withAlias("g"),
  Flag.withDescription("Saved graph name from ~/.config/manotes/config.json."),
);

const add = Command.make(
  "add",
  {
    name: Argument.String("name").pipe(
      Argument.withSchema(Schema.NonEmptyString),
      Argument.withDescription("Local alias for this graph."),
    ),
    url: Flag.String("url").pipe(
      Flag.withSchema(ClientConfig.RelayUrl),
      Flag.withDescription("Relay URL from a client record in Manotes."),
    ),
    key: Flag.Redacted("key").pipe(
      Flag.mapEffect(
        flow(
          Redacted.value,
          Schema.decodeEffect(ClientConfig.ClientKey),
          Effect.mapError(() => {
            return new CliError.InvalidValue({
              kind: "flag",
              option: "key",
              value: "<redacted>",
              expected: "a base64-encoded 32-byte client key",
            });
          }),
        ),
      ),
      Flag.withDescription("Base64-encoded 32-byte client key from Manotes."),
    ),
  },
  Effect.fn("Cli.add")(function* ({ name, url, key }) {
    yield* ClientConfig.saveGraph(name, { url, key });
    yield* Console.log(`Saved graph "${name}".`);
  }),
).pipe(Command.withDescription("Save a graph's relay URL and client key."));

const execute = Command.make(
  "execute",
  {
    graph: graphFlag,
    target: Flag.Literals("target", ["client", "main"]).pipe(
      Flag.withDefault("client"),
      Flag.withDescription(
        "Client includes pending edits and allows writes (default). Main is read-only.",
      ),
    ),
    files: Flag.KeyValuePair("file").pipe(
      Flag.withDefault({}),
      Flag.withDescription("Named upload, e.g. --file vocals=./take.wav. Repeat for more files."),
    ),
    script: Argument.File("script", { mustExist: true }).pipe(
      Argument.optional,
      Argument.withDescription(
        "JavaScript script to run on the connected device. Reads stdin when omitted.",
      ),
    ),
  },
  Effect.fn("Cli.execute")(function* ({ graph, target, script, files }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stdio = yield* Stdio.Stdio;
    const entry = yield* ClientConfig.getGraph(graph);

    const source = yield* Option.match(script, {
      onNone: () => stdio.stdin.pipe(Stream.decodeText(), Stream.mkString),
      onSome: (file) => fs.readFileString(path.resolve(file)),
    });

    const uploads = yield* Effect.forEach(
      Record.toEntries(files),
      Effect.fnUntraced(function* ([name, file]) {
        return { name, filename: path.basename(file), bytes: yield* fs.readFile(file) };
      }),
    );

    const answer = yield* ClientRelay.execute(entry, source, ClientRelay.targets[target], uploads);

    for (const line of answer.output) yield* Console.log(line);

    if (answer.error !== null) {
      return yield* new CliError.UserError({
        cause: new Error(answer.error),
        userMessage: answer.error,
      });
    }

    yield* ClientRelay.saveDownloads(answer.downloads);
  }),
).pipe(
  Command.withDescription(
    "Run sandboxed JavaScript on a connected device via the encrypted relay.",
  ),
  Command.withExamples([
    {
      command: "cat edit.js | manotes execute --graph manotes",
      description:
        "Read JavaScript from stdin. Use api.downloadFile(id, './take.wav') to save a file.",
    },
  ]),
);

const url = Command.make(
  "url",
  {
    graph: graphFlag,
    id: Argument.String("id").pipe(
      Argument.withSchema(Model.RecordId),
      Argument.optional,
      Argument.withDescription("Record ID to open. Omit to show the graph root URL."),
    ),
    open: Flag.Boolean("open").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Open the URL in the default browser."),
    ),
  },
  Effect.fn("Cli.url")(function* ({ graph, id, open }) {
    const entry = yield* ClientConfig.getGraph(graph);

    const href = CliUrl.make(
      { origin: entry.url.origin, graphId: entry.url.pathname[1].graphId },
      Option.getOrUndefined(id),
    );

    yield* Console.log(href);

    if (!open) return;

    yield* CliUrl.open(href);
  }),
).pipe(Command.withDescription("Print a web URL for a record or the graph root."));

const cli = Command.make("manotes").pipe(
  Command.withDescription("Run encrypted scripts against a connected Manotes graph."),
  Command.withSubcommands([add, execute, url]),
);

const runnable = Command.run(cli, { version: "0.0.0" }).pipe(
  Effect.scoped,
  Effect.provide(NodeServices.layer),
  Effect.provide(NodeCrypto.layer),
  Effect.provide(FetchHttpClient.layer),
);

NodeRuntime.runMain(runnable);
