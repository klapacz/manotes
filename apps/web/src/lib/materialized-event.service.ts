import { RecordSchema } from "@manotes/shared/record.schema";
import { Effect, Layer, Context, DateTime } from "effect";
import { EventLog } from "@manotes/shared/event-log.service";
import { MaterializationCheckpointRepo } from "@manotes/shared/materialization-checkpoint.repo";
import { RecordRepo } from "@manotes/shared/record.repo";

type CreateInput = {
  recordId: RecordSchema.Id;
  createdAt: DateTime.Utc;
  payload: Uint8Array<ArrayBufferLike>;
};

export class Service extends Context.Service<Service>()("MaterializedEventService.Service", {
  make: Effect.gen(function* () {
    const eventLog = yield* EventLog.Service;
    const checkpointRepo = yield* MaterializationCheckpointRepo.Service;
    const recordRepo = yield* RecordRepo.Service;

    const create = Effect.fn("MaterializedEventService.create")(function* (input: CreateInput) {
      const event = yield* eventLog.create({
        recordId: input.recordId,
        payload: input.payload,
        createdAt: input.createdAt,
      });

      yield* checkpointRepo.waitUntilAtLeast(event.localSeq);

      return yield* recordRepo.getById(event.recordId);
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

export * as MaterializedEventService from "./materialized-event.service";
