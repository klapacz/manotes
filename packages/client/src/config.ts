import { homedir } from "node:os";
import { McpEncryption } from "@manotes/shared/mcp/encryption";
import { McpToken } from "@manotes/shared/mcp/token";
import {
  Config as EffectConfig,
  Data,
  Effect,
  FileSystem,
  Option,
  Path,
  Schema,
  SchemaGetter,
} from "effect";

export const ClientKey = Schema.RedactedFromValue(
  Schema.Uint8ArrayFromBase64.pipe(
    Schema.check(
      Schema.isMinLength(McpEncryption.KEY_LENGTH),
      Schema.isMaxLength(McpEncryption.KEY_LENGTH),
    ),
  ),
);

const RelayUrlParts = Schema.Struct({
  protocol: Schema.Literals(["http:", "https:"]),
  origin: Schema.NonEmptyString,
  pathname: Schema.TemplateLiteralParser(["/relay/", McpToken.TokenFromString]),
});

export const RelayUrl = Schema.URLFromString.pipe(
  Schema.decodeTo(
    Schema.Struct({
      protocol: Schema.String,
      origin: Schema.String,
      pathname: Schema.String,
    }),
    {
      decode: SchemaGetter.transform((url) => ({
        protocol: url.protocol,
        origin: url.origin,
        pathname: url.pathname,
      })),
      encode: SchemaGetter.transform(({ origin, pathname }) => new URL(pathname, origin)),
    },
  ),
  Schema.decodeTo(RelayUrlParts),
);

export type RelayUrl = typeof RelayUrl.Type;

export const decodeRelayUrl = Schema.decodeEffect(RelayUrl);

export const encodeRelayUrl = Schema.encodeSync(RelayUrl);

export const GraphEntry = Schema.Struct({
  url: RelayUrl,
  key: ClientKey,
});

export type GraphEntry = typeof GraphEntry.Type;

export const Config = Schema.Struct({
  graphs: Schema.Record(Schema.NonEmptyString, GraphEntry),
});

export type Config = typeof Config.Type;

const ConfigFile = Schema.fromJsonString(Config);

const encodeConfigFile = Schema.encodeEffect(ConfigFile);

const decodeConfigFile = Schema.decodeEffect(ConfigFile);

export class GraphNotFoundError extends Data.TaggedError("ClientConfig.GraphNotFoundError")<{
  readonly name: string;
  readonly path: string;
}> {
  override get message() {
    return `Graph "${this.name}" is not configured in ${this.path}. Run \`manotes add ${this.name} --url <relay-url> --key <key>\` first.`;
  }
}

export const saveGraph = Effect.fn("ClientConfig.saveGraph")(function* (
  name: string,
  entry: GraphEntry,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = yield* resolveConfigPath();
  const current = yield* readConfig(filePath);

  const encoded = yield* encodeConfigFile({
    graphs: {
      ...current.graphs,
      [name]: entry,
    },
  });

  yield* fs.makeDirectory(path.dirname(filePath), { recursive: true, mode: 0o700 });
  yield* fs.writeFileString(filePath, `${encoded}\n`, { mode: 0o600 });
});

export const getGraph = Effect.fn("ClientConfig.getGraph")(function* (name: string) {
  const filePath = yield* resolveConfigPath();
  const current = yield* readConfig(filePath);
  const entry = current.graphs[name];

  if (entry === undefined) return yield* new GraphNotFoundError({ name, path: filePath });

  return entry;
});

const resolveConfigPath = Effect.fn("ClientConfig.resolveConfigPath")(function* () {
  const path = yield* Path.Path;

  const xdgConfigHome = yield* EffectConfig.option(
    EffectConfig.schema(Schema.Trim.check(Schema.isNonEmpty()), "XDG_CONFIG_HOME"),
  ).pipe(Effect.orElseSucceed(() => Option.none()));

  const baseDir = Option.getOrElse(xdgConfigHome, () => path.join(homedir(), ".config"));

  return path.join(baseDir, "manotes", "config.json");
});

const readConfig = Effect.fn("ClientConfig.readConfig")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;

  if (!(yield* fs.exists(filePath))) return { graphs: {} } satisfies Config;

  return yield* fs.readFileString(filePath).pipe(Effect.flatMap(decodeConfigFile));
});

export * as ClientConfig from "./config";
