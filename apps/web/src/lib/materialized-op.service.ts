import { Effect, Layer, Context } from "effect";
import { OpLogWriter } from "@manotes/shared/op-log-writer.service";
import { MaterializationCheckpointRepo } from "@manotes/shared/materialization-checkpoint.repo";
import { RecordRepo } from "@manotes/shared/record.repo";

export class Service extends Context.Service<Service>()("MaterializedOpService.Service", {
  make: Effect.gen(function* () {
    const checkpointRepo = yield* MaterializationCheckpointRepo.Service;
    const recordRepo = yield* RecordRepo.Service;

    const write = (tag: keyof OpLogWriter.Writer) => {
      return Effect.fn("MaterializedOpService.write")(function* (input: OpLogWriter.Input) {
        const writer = yield* OpLogWriter.require;
        const op = yield* writer[tag](input);
        yield* checkpointRepo.waitUntilAtLeast(op.localSeq);

        return yield* recordRepo.getById(op.recordId);
      });
    };

    return { edit: write("edit"), upload: write("upload") };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(MaterializationCheckpointRepo.Service.layer),
    Layer.provide(RecordRepo.Service.layer),
  );
}

export * as MaterializedOpService from "./materialized-op.service";
