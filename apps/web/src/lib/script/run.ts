import { ExecuteApi } from "@manotes/shared/execute-api";
import { ExecuteScript } from "@manotes/shared/execute-script";
import type { RecordSchema } from "@manotes/shared/record.schema";
import { Console, Effect } from "effect";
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
  const branch = yield* branches.open(input.clientId);
  const api = yield* ExecuteApi.makeApi().pipe(Effect.provideContext(branch.context));

  const error = yield* ExecuteScript.run(input.source, input.label, api).pipe(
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

  if (error === null) yield* branch.publish();

  return { output, error };
}, Effect.scoped);

export * as ScriptRun from "./run";
