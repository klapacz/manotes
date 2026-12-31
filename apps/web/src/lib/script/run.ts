import type * as Model from "@manotes/model";
import { McpRelay } from "@manotes/api/mcp/relay";
import { ExecuteScript } from "@manotes/shared/execute-script";
import { Console, Effect, Result } from "effect";
import { BranchService } from "../branch.service";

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
    const branch = yield* branches.main(input.access);

    return yield* execute(input.source, input.label, branch);
  }

  const branch = yield* branches.open({
    clientId: input.clientId,
    access: input.access,
    uploads: input.uploads,
  });

  const result = yield* execute(input.source, input.label, branch);

  if (result.error !== null) return result;

  return yield* branch.publish().pipe(
    Effect.as(result),
    Effect.catchTag("ClientBranch.WriteAccessDenied", (error) => {
      return Effect.succeed({ output: [], error: error.message });
    }),
  );
}, Effect.scoped);

const execute = Effect.fnUntraced(function* (
  source: string,
  label: string,
  branch: BranchService.Branch,
) {
  const output: string[] = [];
  const downloads: McpRelay.Download[] = [];

  const result = yield* ExecuteScript.run(source, label, branch.api, (id, path) => {
    return Effect.gen(function* () {
      const bytes = yield* branch.readFile(id);
      downloads.push({ path, bytes });
    });
  }).pipe(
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

  return { output, error: null, value: result.success, downloads };
});

export * as ScriptRun from "./run";
