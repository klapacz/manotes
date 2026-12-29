import { Data, Effect, Layer } from "effect";
import { OpLog } from "@manotes/shared/op-log.service";
import { GraphBackup } from "@manotes/shared/graph-backup/service";
import type { GraphBackupSchema } from "@manotes/shared/graph-backup/schema";
import { Materializer } from "@manotes/shared/materializer.service";
import { RecordFiles } from "../record-files";
import { GraphDatabase } from "./graph-database";

export class InitializationError extends Data.TaggedError("GraphInitializationError")<{
  readonly cause: unknown;
}> {}

export const initialize = Effect.fn("GraphInitialize.initialize")(function* (opts: {
  readonly localGraphId: string;
  readonly backup?: GraphBackupSchema.Bundle;
}) {
  yield* Effect.gen(function* () {
    if (opts.backup !== undefined) {
      const backups = yield* GraphBackup.Service;
      yield* backups.restore(opts.backup, RecordFiles.restore);
    }

    const materializer = yield* Materializer.Service;
    yield* materializer.catchUp();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(GraphBackup.Service.layer, Materializer.Service.layer).pipe(
        Layer.provideMerge(OpLog.main),
        Layer.provideMerge(GraphDatabase.layer({ localGraphId: opts.localGraphId })),
      ),
    ),
    Effect.mapError((cause) => new InitializationError({ cause })),
  );
}, Effect.scoped);

export * as GraphInitialize from "./graph-initialize";
