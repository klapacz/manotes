import type * as Api from "@manotes/api";
import type { McpRelay } from "@manotes/api/mcp/relay";
import { Console, Context, Data, Effect, FileSystem, Layer, Schema } from "effect";
import { Aead, SecureRandom } from "effect/crypto";
import { HttpClient } from "effect/http";
import { AtomicScript } from "./atomic-script";
import { ClientConfig } from "./config";
import { ClientRelay } from "./relay";

export class TransportError extends Data.TaggedError("Manotes.TransportError")<{
  readonly cause: Effect.Error<ReturnType<typeof ClientRelay.execute>>;
}> {
  override get message() {
    return this.cause.message;
  }
}

export class ExecutionError extends Data.TaggedError("Manotes.ExecutionError")<{
  readonly message: string;
}> {}

export class OutputDecodeError extends Data.TaggedError("Manotes.OutputDecodeError")<{
  readonly cause: Schema.SchemaError;
}> {
  override get message() {
    return "The script succeeded, but its result did not match the output schema. Writes may already be published.";
  }
}

type Config = { readonly graph: string };

type OutputSchema = Schema.ConstraintCodec<unknown, Schema.Json | void, unknown, unknown>;

type ReadApi = Pick<Api.Methods, "list" | "listProps" | "showList" | "downloadFile">;

type AtomicOptions<Input, Output extends OutputSchema, Target extends McpRelay.Target> = {
  /** Defaults to the client's writable branch. Main reads exclude pending edits. */
  readonly target?: Target;
  readonly input?: Input;
  /** Decoded locally after the device publishes the script's writes. */
  readonly output: Output;
  /** Runs in Psychoscript. Pass local values through input instead of capturing them. */
  readonly run: (
    api: Target["readonly"] extends false ? Api.Methods : ReadApi,
    input: NoInfer<Input>,
  ) => Promise<NoInfer<Output["Encoded"]>>;
};

export class Service extends Context.Service<Service>()("Manotes.Service", {
  make: Effect.fn("Manotes.make")(function* (config: Config) {
    const graph = yield* ClientConfig.getGraph(config.graph);
    const fs = yield* FileSystem.FileSystem;
    const http = yield* HttpClient.HttpClient;
    const aead = yield* Aead.Aead;
    const random = yield* SecureRandom.SecureRandom;

    const atomic = Effect.fn("Manotes.atomic")(function* <
      Output extends OutputSchema,
      const Input extends Schema.Json | undefined = undefined,
      const Target extends McpRelay.Target = typeof McpRelay.client,
    >(options: AtomicOptions<Input, Output, Target>) {
      const script = yield* AtomicScript.serialize(options);

      const answer = yield* ClientRelay.execute(graph, script, options.target).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.provideService(Aead.Aead, aead),
        Effect.provideService(SecureRandom.SecureRandom, random),
        Effect.mapError((cause) => new TransportError({ cause })),
      );

      for (const line of answer.output) yield* Console.log(line);

      if (answer.error !== null) return yield* new ExecutionError({ message: answer.error });

      yield* ClientRelay.saveDownloads(answer.downloads).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
      );

      return yield* Schema.decodeUnknownEffect(options.output)(answer.value).pipe(
        Effect.mapError((cause) => new OutputDecodeError({ cause })),
      );
    });

    return { atomic };
  }),
}) {}

export function layer(config: Config) {
  return Layer.effect(Service, Service.make(config));
}

export * as Manotes from "./manotes";
