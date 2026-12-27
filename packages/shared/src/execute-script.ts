import { RecordSchema } from "./record.schema";
import type {
  CodemodeSandboxBase,
  CodemodeSandboxBaseOptions,
  CodemodeTool,
} from "@earendil-works/pi-codemode/portable";
import { Console, Context, Data, Effect, Schema } from "effect";
import { ExecuteApi, type Api } from "./execute-api";
import { CliList } from "./list";
import { RecordRepo } from "./record.repo";

/** Hosts provide the VM runtime, e.g. Node worker threads or a browser Web Worker. */
export class Sandbox extends Context.Service<
  Sandbox,
  { readonly make: (options: CodemodeSandboxBaseOptions) => CodemodeSandboxBase }
>()("ExecuteScript.Sandbox") {}

export class ScriptExecutionError extends Data.TaggedError("ExecuteScript.ScriptExecutionError")<{
  scriptPath: string;
  message: string;
  cause: unknown;
}> {}

export const run = Effect.fn("ExecuteScript.run")(function* (
  source: string,
  scriptPath: string,
  api: Api,
) {
  const sandboxes = yield* Sandbox;
  const pending: Promise<unknown>[] = [];
  const output = yield* Console.Console;

  const result = yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      return sandboxes.make({
        globals: createGlobals(api, pending, output),
        memoryLimitBytes: 256 * 1024 * 1024,
      });
    }),
    (sandbox) => {
      return Effect.tryPromise({
        try: (signal) => sandbox.execute(source, { signal }),
        catch: (cause) => {
          return new ScriptExecutionError({
            scriptPath,
            message: "Could not execute script",
            cause,
          });
        },
      });
    },
    (sandbox) => {
      return Effect.gen(function* () {
        yield* Effect.promise(() => sandbox.close());
        // Wait for interrupted transactions before the caller closes the database.
        yield* Effect.promise(() => Promise.allSettled(pending));
      });
    },
  );

  for (const item of result.output) {
    if (item.type === "text") yield* Console.log(item.text);
  }

  if (!result.ok) {
    return yield* Effect.fail(
      new ScriptExecutionError({
        scriptPath,
        message: `${scriptPath}: ${result.error.message}`,
        cause: result.error,
      }),
    );
  }

  return yield* decodeValue(result.value);
});

function createGlobals(
  api: Api,
  pending: Promise<unknown>[],
  output: Console.Console,
): CodemodeTool[] {
  return [
    {
      name: "api.list",
      spread: true,
      execute: (args, { signal }) => {
        const [options] = decodeListArgs(args);
        const call = api.list(options ?? undefined, signal);
        pending.push(call);

        return call;
      },
    },
    {
      name: "api.listProps",
      spread: true,
      execute: (args, { signal }) => {
        decodeListPropsArgs(args);
        const call = api.listProps(signal);
        pending.push(call);

        return call;
      },
    },
    {
      name: "api.showList",
      spread: true,
      execute: (args) => {
        const [format, items] = decodeShowListArgs(args);
        const rendered = CliList.format(format, items);

        if (rendered.length > 0) output.log(rendered);
      },
    },
    {
      name: "api.editRecord",
      spread: true,
      execute: (args, { signal }) => {
        const [id, ops] = decodeEditRecordArgs(args);
        const call = api.editRecord(id, ops, signal);
        pending.push(call);

        return call;
      },
    },
    {
      name: "api.createRecord",
      spread: true,
      execute: (args, { signal }) => {
        const [init, ops] = decodeCreateRecordArgs(args);
        const call = api.createRecord(init, ops, signal);
        pending.push(call);

        return call;
      },
    },
  ];
}

const decodeValue = Schema.decodeUnknownEffect(Schema.UndefinedOr(Schema.Json));

const decodeEditRecordArgs = Schema.decodeUnknownSync(
  Schema.Tuple([RecordSchema.Id, Schema.Array(ExecuteApi.UpdateOp)]),
);

const decodeCreateRecordArgs = Schema.decodeUnknownSync(
  Schema.Tuple([ExecuteApi.CreateInit, Schema.Array(ExecuteApi.CreateOp)]),
);

const decodeListArgs = Schema.decodeUnknownSync(
  Schema.Tuple([Schema.optionalKey(Schema.NullOr(RecordRepo.ListOpts))]),
);

const decodeListPropsArgs = Schema.decodeUnknownSync(Schema.Tuple([]));

const decodeShowListArgs = Schema.decodeUnknownSync(
  Schema.Tuple([CliList.Format, Schema.Array(CliList.Item)]),
);

export * as ExecuteScript from "./execute-script";
