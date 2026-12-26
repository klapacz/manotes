import { ExecuteApi } from "@manotes/shared/execute-api";
import { ExecuteScript } from "@manotes/shared/execute-script";
import type { RecordSchema } from "@manotes/shared/record.schema";
import { Console, Effect, Exit } from "effect";
import { BranchService } from "../branch.service";
import { ScriptSandbox } from "./sandbox";

/** Publish the run's buffered writes to the client's branch only after the sandbox exits successfully. */
export const run = Effect.fn("ScriptRun.run")(function* (input: {
  readonly clientId: RecordSchema.Id;
  readonly source: string;
  readonly label: string;
}) {
  const branches = yield* BranchService.Service;
  const output: string[] = [];
  const branch = yield* branches.fork(input.clientId);

  return yield* Effect.gen(function* () {
    const error = yield* Effect.gen(function* () {
      const branchContext = yield* branches.open(branch);

      return yield* Effect.gen(function* () {
        const api = yield* ExecuteApi.makeApi();

        return yield* ExecuteScript.run(input.source, input.label, api).pipe(
          Effect.provideService(ExecuteScript.Sandbox, ScriptSandbox.browserSandbox),
          Effect.provideService(Console.Console, {
            ...console,
            // `ExecuteScript.run` logs each text item the script printed.
            log: (...args) => {
              output.push(args.join(" "));
            },
          }),
          Effect.as(null),
          // Script failures sit next to the output; anything else fails the run.
          Effect.catchTag("ExecuteScript.ScriptExecutionError", (error) => {
            return Effect.succeed(error.message);
          }),
        );
      }).pipe(Effect.provide(branchContext));
    }).pipe(Effect.scoped);

    if (error !== null) {
      yield* branches.discard(branch);

      return { output, error };
    }

    yield* branches.publish(branch);

    return { output, error: null };
  }).pipe(
    Effect.onExit((exit) => {
      return Exit.isFailure(exit) ? branches.discard(branch).pipe(Effect.ignore) : Effect.void;
    }),
  );
});

export * as ScriptRun from "./run";
