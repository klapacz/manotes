import type * as Model from "@manotes/model";
import { McpRelay } from "@manotes/api/mcp/relay";
import type { ExecuteApi } from "@manotes/shared/execute-api";
import { ExecuteScript } from "@manotes/shared/execute-script";
import { Console, Effect, Result } from "effect";
import { BranchService } from "../branch.service";
import { ScriptSandbox } from "./sandbox";

/** Publish the run's buffered writes to the client's branch only after the sandbox exits successfully. */
export const run = Effect.fn("ScriptRun.run")(function* (input: {
  readonly clientId: Model.RecordId;
  readonly access: Model.TargetFilter;
  readonly target: McpRelay.Target;
  readonly source: string;
  readonly label: string;
  readonly uploads?: ReadonlyArray<McpRelay.Upload>;
}) {
  const branches = yield* BranchService.Service;

  if (McpRelay.Target.guards.main(input.target)) {
    const api = yield* branches.main(input.access);

    return yield* execute(input.source, input.label, api);
  }

  const branch = yield* branches.open({
    clientId: input.clientId,
    access: input.access,
    uploads: input.uploads,
  });

  const result = yield* execute(input.source, input.label, branch.api);

  if (result.error === null) yield* branch.publish();

  return result;
}, Effect.scoped);

const execute = Effect.fnUntraced(function* (
  source: string,
  label: string,
  api: ExecuteApi.HostApi,
) {
  const output: string[] = [];

  const result = yield* ExecuteScript.run(source, label, api).pipe(
    Effect.provideService(ExecuteScript.Sandbox, ScriptSandbox.browserSandbox),
    Effect.provideService(Console.Console, {
      ...console,
      // `ExecuteScript.run` logs each text item the script printed.
      log: (...args) => {
        output.push(args.join(" "));
      },
    }),
    Effect.result,
  );

  if (Result.isFailure(result)) return { output, error: result.failure.message };

  return { output, error: null, value: result.success };
});

export * as ScriptRun from "./run";
