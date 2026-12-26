import { Array, Boolean, Context, Effect, Layer, Schema, Stream, SubscriptionRef } from "effect";
import { nanoid } from "nanoid";
import { EventRepo } from "./event.repo";
import type { OplogTables } from "./oplog.tables";
import { RecordSchema } from "./record.schema";

export type Log = Pick<
  EventRepo.Repo,
  "create" | "getMaxLocalSeq" | "visibleEdits" | "streamBatchMaxLocalSeq"
>;

export class Service extends Context.Service<Service, Log>()("EventLog.Service") {
  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const repo = yield* EventRepo.Service;

      return Layer.succeed(
        Service,
        Service.of({
          create: repo.create,
          getMaxLocalSeq: repo.getMaxLocalSeq,
          visibleEdits: repo.visibleEdits,
          streamBatchMaxLocalSeq: repo.streamBatchMaxLocalSeq,
        }),
      );
    }),
  ).pipe(Layer.provide(EventRepo.Service.layer));
}

export type Buffered = {
  readonly layer: Layer.Layer<Service>;
  readonly pendingWrites: Effect.Effect<ReadonlyArray<EventRepo.Record>>;
};

export const makeBuffered = Effect.fn("EventLog.makeBuffered")(function* (input: {
  readonly base: EventRepo.Repo;
  readonly baseLocalSeq: number;
  readonly draftEdits: ReadonlyArray<OplogTables.EditOp>;
}): Effect.fn.Return<Buffered> {
  const baseLocalSeq = input.baseLocalSeq;

  // Only the temporary projection sees these positions. Draft edits can predate main's checkpoint.
  const draft = Array.map(input.draftEdits, (edit, index): EventRepo.Record => ({
    id: edit.id,
    localSeq: baseLocalSeq + index + 1,
    recordId: edit.recordId,
    payload: edit.payload,
    createdAt: edit.createdAt,
    commitSeq: edit.commitSeq,
  }));

  const draftEndLocalSeq = baseLocalSeq + draft.length;
  const buffer = yield* SubscriptionRef.make<ReadonlyArray<EventRepo.Record>>([]);
  const pendingWrites = SubscriptionRef.get(buffer);

  const getMaxLocalSeq: Log["getMaxLocalSeq"] = Effect.fn("EventLog.buffered.getMaxLocalSeq")(
    function* () {
      const writes = yield* pendingWrites;

      return draftEndLocalSeq + writes.length;
    },
  );

  const create: Log["create"] = Effect.fn("EventLog.buffered.create")(function* (event) {
    yield* Schema.decodeEffect(RecordSchema.CreateId)(event.recordId);

    return yield* SubscriptionRef.modify(buffer, (writes) => {
      const created: EventRepo.Record = {
        localSeq: draftEndLocalSeq + writes.length + 1,
        recordId: event.recordId,
        payload: event.payload,
        createdAt: event.createdAt,
        id: event.id ?? nanoid(),
        commitSeq: null,
      };

      return [created, Array.append(writes, created)];
    });
  });

  const visibleEdits: Log["visibleEdits"] = Effect.fn("EventLog.buffered.visibleEdits")(
    function* (range) {
      const baseEvents = yield* Boolean.match(range.afterLocalSeq < baseLocalSeq, {
        onFalse: () => Effect.succeed(Array.empty<EventRepo.Record>()),
        onTrue: () => {
          return input.base.visibleEdits({
            recordId: range.recordId,
            afterLocalSeq: range.afterLocalSeq,
            upToLocalSeq: Math.min(range.upToLocalSeq, baseLocalSeq),
          });
        },
      });

      if (range.upToLocalSeq <= baseLocalSeq) return baseEvents;

      const matches = (event: EventRepo.Record) => {
        return (
          (range.recordId === undefined || event.recordId === range.recordId) &&
          event.localSeq > range.afterLocalSeq &&
          event.localSeq <= range.upToLocalSeq
        );
      };

      const writes = yield* pendingWrites;
      const newEvents = Array.filter(writes, matches);

      if (range.afterLocalSeq >= draftEndLocalSeq) return newEvents;

      const draftEvents = Array.filter(draft, matches);

      return Array.flatten([baseEvents, draftEvents, newEvents]);
    },
  );

  const streamBatchMaxLocalSeq: Log["streamBatchMaxLocalSeq"] = Effect.fn(
    "EventLog.buffered.streamBatchMaxLocalSeq",
  )(function* (batch) {
    if (batch.afterLocalSeq < baseLocalSeq) {
      const maxLocalSeq = yield* input.base.streamBatchMaxLocalSeq(batch);

      return maxLocalSeq.pipe(Stream.map((seq) => Math.min(seq, baseLocalSeq)));
    }

    const end = batch.afterLocalSeq + (batch.limit ?? Infinity);

    return SubscriptionRef.changes(buffer).pipe(
      Stream.map((writes) => Math.min(draftEndLocalSeq + writes.length, end)),
      Stream.changes,
    );
  });

  return {
    layer: Layer.succeed(
      Service,
      Service.of({
        create,
        getMaxLocalSeq,
        visibleEdits,
        streamBatchMaxLocalSeq,
      }),
    ),
    pendingWrites,
  };
});

export * as EventLog from "./event-log.service";
