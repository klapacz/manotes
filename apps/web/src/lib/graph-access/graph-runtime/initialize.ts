import { Data, Effect, Layer } from "effect";
import { EventLog } from "@manotes/shared/event-log.service";
import { EventRepo } from "@manotes/shared/event.repo";
import type { GraphBackupSchema } from "@manotes/shared/graph-backup/schema";
import { Materializer } from "@manotes/shared/materializer.service";
import { GraphDatabase } from "./database";

export class InitializationError extends Data.TaggedError("GraphInitializationError")<{
  readonly cause: unknown;
}> {}

export const initialize = Effect.fn("GraphInitialize.initialize")(function* (opts: {
  readonly localGraphId: string;
  readonly events?: GraphBackupSchema.Bundle["events"];
}) {
  yield* Effect.gen(function* () {
    if (opts.events !== undefined) {
      const events = yield* EventRepo.Service;
      yield* events.importBackupEvents(opts.events);
    }

    const materializer = yield* Materializer.Service;
    yield* materializer.catchUp();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(EventRepo.Service.layer, Materializer.Service.layer).pipe(
        Layer.provideMerge(EventLog.Service.layer),
        Layer.provideMerge(GraphDatabase.layer({ localGraphId: opts.localGraphId })),
      ),
    ),
    Effect.mapError((cause) => new InitializationError({ cause })),
  );
}, Effect.scoped);

export * as GraphInitialize from "./initialize";
