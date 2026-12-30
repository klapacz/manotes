import * as Api from "@manotes/api";
import * as Model from "@manotes/model";
import type {
  CodemodeSandboxBase,
  CodemodeSandboxBaseOptions,
  CodemodeTool,
} from "@earendil-works/pi-codemode/portable";
import { Console, Context, Data, Effect, Predicate, Schema } from "effect";
import type { HostApi } from "./execute-api";
import { CliList } from "./list";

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

type DownloadFile = (id: Model.RecordId, path: string, signal: AbortSignal) => Promise<void>;

export const run = Effect.fn("ExecuteScript.run")(function* (
  source: string,
  scriptPath: string,
  api: HostApi,
  downloadFile: DownloadFile,
) {
  const sandboxes = yield* Sandbox;
  const pending: Promise<unknown>[] = [];
  const output = yield* Console.Console;

  const result = yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      return sandboxes.make({
        globals: createGlobals(api, pending, output, downloadFile),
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
  api: HostApi,
  pending: Promise<unknown>[],
  output: Console.Console,
  downloadFile: DownloadFile,
): CodemodeTool[] {
  const downloadVisibleFile: DownloadFile = async (id, path, signal) => {
    const filter = [Model.makeFilterExpr.cmp({ val: ["id", "=", id] })];
    const [record] = await api.list({ filter }, signal);

    if (!Predicate.isTagged(record, "file")) throw new Error(`File not found: ${id}`);

    await downloadFile(record.id, path, signal);
  };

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
      name: "api.downloadFile",
      spread: true,
      execute: (args, { signal }) => {
        const [id, path] = decodeDownloadFileArgs(args);

        const call = downloadVisibleFile(id, path, signal);
        pending.push(call);

        return call;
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
        const [init, ops = []] = decodeCreateRecordArgs(args);
        const call = api.createRecord(init, ops, signal);
        pending.push(call);

        return call;
      },
    },
  ];
}

const decodeDownloadFileArgs = Schema.decodeUnknownSync(Api.DownloadFileArgs);

const decodeValue = Schema.decodeUnknownEffect(Schema.UndefinedOr(Schema.Json));

const decodeEditRecordArgs = Schema.decodeUnknownSync(Api.EditRecordArgs);

const decodeCreateRecordArgs = Schema.decodeUnknownSync(Api.CreateRecordArgs);

const decodeListArgs = Schema.decodeUnknownSync(Api.ListArgs);

const decodeListPropsArgs = Schema.decodeUnknownSync(Api.ListPropsArgs);

const decodeShowListArgs = Schema.decodeUnknownSync(Api.ShowListArgs);

export * as ExecuteScript from "./execute-script";
