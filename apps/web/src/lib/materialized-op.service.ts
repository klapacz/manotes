import { RecordSchema } from "@manotes/shared/record.schema";
import { Effect, Layer, Context, DateTime } from "effect";
import { OpLogWriter } from "@manotes/shared/op-log-writer.service";
import { MaterializationCheckpointRepo } from "@manotes/shared/materialization-checkpoint.repo";
import { RecordRepo } from "@manotes/shared/record.repo";

type CreateInput = {
  recordId: RecordSchema.Id;
  createdAt: DateTime.Utc;
  payload: Uint8Array<ArrayBufferLike>;
};

export class Service extends Context.Service<Service>()("MaterializedOpService.Service", {
  make: Effect.gen(function* () {
    const checkpointRepo = yield* MaterializationCheckpointRepo.Service;
    const recordRepo = yield* RecordRepo.Service;

    const create = Effect.fn("MaterializedOpService.create")(function* (input: CreateInput) {
      const writer = yield* OpLogWriter.require;

      const edit = yield* writer.create({
        recordId: input.recordId,
        payload: input.payload,
        createdAt: input.createdAt,
      });

      yield* checkpointRepo.waitUntilAtLeast(edit.localSeq);

      return yield* recordRepo.getById(edit.recordId);
    });

    return {
      create,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(MaterializationCheckpointRepo.Service.layer),
    Layer.provide(RecordRepo.Service.layer),
  );
}

export * as MaterializedOpService from "./materialized-op.service";
