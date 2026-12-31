import * as Api from "@manotes/api";
import * as Model from "@manotes/model";
import { Console, Data, Deferred, Effect, FiberSet, Predicate, Schema } from "effect";
import { Host, type Runtime } from "psychoscript/effect";
import type { Node } from "prosekit/pm/model";
import { type AccessDenied, type HostApi, RunDenial } from "./execute-api";
import { CliList } from "./list";
import { RECORD_SCHEMA } from "./prosemirror/app-schema";
import { MdSerialize } from "./prosemirror/md/serialize";
import { ScriptRuntime } from "./script-runtime";

export class ScriptExecutionError extends Data.TaggedError("ExecuteScript.ScriptExecutionError")<{
  scriptPath: string;
  message: string;
  cause: unknown;
}> {}

type DownloadFile<E> = (id: Model.RecordId, path: string) => Effect.Effect<void, E>;

export const run = Effect.fn("ExecuteScript.run")(function* <DownloadError>(
  source: string,
  scriptPath: string,
  api: HostApi,
  downloadFile: DownloadFile<DownloadError>,
) {
  // Psychoscript interrupts unfinished calls. Wait for their transaction finalizers
  // before the caller publishes writes or closes the database.
  const pending = yield* FiberSet.make();
  const output = yield* Console.Console;
  const denied = yield* Deferred.make<never, AccessDenied>();

  function tool<Args, A, E>(
    schema: Schema.Decoder<Args>,
    execute: (args: Args) => Effect.Effect<A, E>,
  ) {
    const decode = Schema.decodeUnknownEffect(schema);

    return Host.fn(
      (args) => {
        return Effect.gen(function* () {
          const fiber = yield* Effect.fiber;
          yield* FiberSet.add(pending, fiber);
          const input = yield* decode(args);

          return yield* execute(input).pipe(Effect.provideService(RunDenial, denied));
        });
      },
      { type: "async" },
    );
  }

  const apiMethods = {
    list: tool(Api.ListArgs, ([options]) => api.list(options ?? undefined)),
    listProps: tool(Api.ListPropsArgs, () => api.listProps()),
    showList: tool(Api.ShowListArgs, ([format, items]) => {
      const rendered = CliList.format(format, items);

      return Effect.sync(() => {
        if (rendered.length > 0) output.log(rendered);
      });
    }),
    recordRef: reference(Api.RecordRefArgs, ([id]) => RECORD_SCHEMA.node("backlink", { id })),
    streamRef: reference(Api.StreamRefArgs, ([settings]) => {
      return RECORD_SCHEMA.node("streamRef", settings);
    }),
    downloadFile: tool(Api.DownloadFileArgs, ([id, path]) => {
      const filter = [Model.makeFilterExpr.cmp({ val: ["id", "=", id] })];

      return Effect.flatMap(
        api.list({ filter }),
        ([record]): Effect.Effect<void, Error | DownloadError> => {
          if (!Predicate.isTagged(record, "file")) {
            return Effect.fail(new Error(`File not found: ${id}`));
          }

          return downloadFile(record.id, path);
        },
      );
    }),
    editRecord: tool(Api.EditRecordArgs, ([id, ops]) => api.editRecord(id, ops)),
    createRecord: tool(Api.CreateRecordArgs, ([init, ops = []]) => api.createRecord(init, ops)),
  };

  // Like showList, text prints immediately. Psychoscript buffers console logs until the run ends.
  const text = Host.fn(([value]: readonly unknown[]) => {
    output.log(Predicate.isString(value) ? value : JSON.stringify(value));
  });

  const globals = { api: apiMethods, text };
  const runtime = ScriptRuntime.make({ ...globals, globalThis: globals });

  const execution = Effect.gen(function* () {
    // Keep host logs out of the script output.
    const result = yield* runtime
      .execute(source)
      .pipe(Effect.provideService(Console.Console, console));

    // The script can finish while an unawaited call is rolling back.
    yield* FiberSet.clear(pending);
    const failed = yield* Deferred.isDone(denied);

    if (failed) return yield* Deferred.await(denied);

    return result;
  });

  const result = yield* Effect.raceFirst(execution, Deferred.await(denied)).pipe(
    Effect.mapError((cause) => {
      return new ScriptExecutionError({
        scriptPath,
        message: `${scriptPath}: ${cause.message}`,
        cause,
      });
    }),
  );

  for (const line of result.logs ?? []) yield* Console.log(line);

  return yield* scriptValue(result, scriptPath);
}, Effect.scoped);

function reference<Args>(schema: Schema.Decoder<Args>, node: (args: Args) => Node) {
  const decode = Schema.decodeUnknownEffect(schema);

  return Host.fn((args) => {
    return Effect.map(decode(args), (input) => MdSerialize.inline(node(input)));
  });
}

function scriptValue(result: Runtime.Result, scriptPath: string) {
  if (!result.ok) {
    return Effect.fail(
      new ScriptExecutionError({
        scriptPath,
        message: `${scriptPath}: ${result.error.message}`,
        cause: result.error,
      }),
    );
  }

  return Effect.succeed(result.value);
}

export * as ExecuteScript from "./execute-script";
