import { Array, Boolean, Context, Effect, Layer, Schema, Stream, SubscriptionRef } from "effect";
import { nanoid } from "nanoid";
import { EventRepo } from "./event.repo";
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
  readonly events: Effect.Effect<ReadonlyArray<EventRepo.Record>>;
};

/**
 * Overlays in-memory event writes on top of a snapshot of `base` up to `baseLocalSeq`.
 * Used for atomic ephemeral branch execution: scripts materialize into a COW projection
 * fork and only flush buffered events to `OplogDB` on publish.
 */
export const makeBuffered = Effect.fn("EventLog.makeBuffered")(function* (
  base: EventRepo.Repo,
  baseLocalSeq: number,
): Effect.fn.Return<Buffered> {
  const buffer = yield* SubscriptionRef.make<ReadonlyArray<EventRepo.Record>>([]);

  const getMaxLocalSeq: Log["getMaxLocalSeq"] = Effect.fn("EventLog.buffered.getMaxLocalSeq")(
    function* () {
      const events = yield* SubscriptionRef.get(buffer);

      return baseLocalSeq + events.length;
    },
  );

  const create: Log["create"] = Effect.fn("EventLog.buffered.create")(function* (event) {
    yield* Schema.decodeEffect(RecordSchema.CreateId)(event.recordId);

    return yield* SubscriptionRef.modify(buffer, (events) => {
      const created: EventRepo.Record = {
        localSeq: baseLocalSeq + events.length + 1,
        recordId: event.recordId,
        payload: event.payload,
        createdAt: event.createdAt,
        id: event.id ?? nanoid(),
        commitSeq: null,
      };

      return [created, Array.append(events, created)];
    });
  });

  const visibleEdits: Log["visibleEdits"] = Effect.fn("EventLog.buffered.visibleEdits")(
    function* (range) {
      const baseEvents = yield* Boolean.match(range.afterLocalSeq < baseLocalSeq, {
        onFalse: () => Effect.succeed(Array.empty<EventRepo.Record>()),
        onTrue: () => {
          return base.visibleEdits({
            ...range,
            upToLocalSeq: Math.min(range.upToLocalSeq, baseLocalSeq),
          });
        },
      });

      const buffered = yield* SubscriptionRef.get(buffer);

      const localEvents = Array.filter(buffered, (event) => {
        return (
          (range.recordId === undefined || event.recordId === range.recordId) &&
          event.localSeq > range.afterLocalSeq &&
          event.localSeq <= range.upToLocalSeq
        );
      });

      return Array.appendAll(baseEvents, localEvents);
    },
  );

  const streamBatchMaxLocalSeq: Log["streamBatchMaxLocalSeq"] = Effect.fn(
    "EventLog.buffered.streamBatchMaxLocalSeq",
  )(function* (input) {
    if (input.afterLocalSeq < baseLocalSeq) {
      const maxLocalSeq = yield* base.streamBatchMaxLocalSeq(input);

      return maxLocalSeq.pipe(Stream.map((seq) => Math.min(seq, baseLocalSeq)));
    }

    const end = input.afterLocalSeq + (input.limit ?? Infinity);

    return SubscriptionRef.changes(buffer).pipe(
      Stream.map((events) => Math.min(baseLocalSeq + events.length, end)),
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
    events: SubscriptionRef.get(buffer),
  };
});

export * as EventLog from "./event-log.service";
