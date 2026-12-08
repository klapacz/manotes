import {
  Array,
  Boolean,
  Context,
  Effect,
  Layer,
  pipe,
  Schema,
  Stream,
  SubscriptionRef,
} from "effect";
import { nanoid } from "nanoid";
import { EventRepo } from "./event.repo";
import { RecordSchema } from "./record.schema";

export type Log = Pick<
  EventRepo.Repo,
  "create" | "getMaxLocalSeq" | "findForRecordBetweenIds" | "streamAfterGlobalId"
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
          findForRecordBetweenIds: repo.findForRecordBetweenIds,
          streamAfterGlobalId: repo.streamAfterGlobalId,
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
        commitSeq: event.commitSeq ?? null,
      };

      return [created, Array.append(events, created)];
    });
  });

  const findForRecordBetweenIds: Log["findForRecordBetweenIds"] = Effect.fn(
    "EventLog.buffered.findForRecordBetweenIds",
  )(function* ({ recordId, afterLocalSeq, upToLocalSeq }) {
    const baseEvents = yield* Boolean.match(afterLocalSeq < baseLocalSeq, {
      onFalse: () => Effect.succeed(Array.empty<EventRepo.Record>()),
      onTrue: () => {
        return base.findForRecordBetweenIds({
          recordId,
          afterLocalSeq,
          upToLocalSeq: Math.min(upToLocalSeq, baseLocalSeq),
        });
      },
    });

    const localEvents = yield* SubscriptionRef.get(buffer).pipe(
      Effect.map(
        Array.filter((event) => {
          return (
            event.recordId === recordId &&
            event.localSeq > afterLocalSeq &&
            event.localSeq <= upToLocalSeq
          );
        }),
      ),
    );

    return Array.appendAll(baseEvents, localEvents);
  });

  const streamAfterGlobalId: Log["streamAfterGlobalId"] = (afterLocalSeq, limit) => {
    return Effect.sync(() => {
      return SubscriptionRef.changes(buffer).pipe(
        Stream.mapEffect((localEvents) => {
          return Effect.gen(function* () {
            const baseEvents = yield* Boolean.match(afterLocalSeq < baseLocalSeq, {
              onFalse: () => Effect.succeed(Array.empty<EventRepo.Record>()),
              onTrue: () => {
                return base.findBetweenLocalSeq({
                  afterLocalSeq,
                  upToLocalSeq: baseLocalSeq,
                  limit,
                });
              },
            });

            const matchingLocal = Array.filter(
              localEvents,
              (event) => event.localSeq > afterLocalSeq,
            );

            return pipe(baseEvents, Array.appendAll(matchingLocal), Array.take(limit));
          });
        }),
      );
    });
  };

  return {
    layer: Layer.succeed(
      Service,
      Service.of({
        create,
        getMaxLocalSeq,
        findForRecordBetweenIds,
        streamAfterGlobalId,
      }),
    ),
    events: SubscriptionRef.get(buffer),
  };
});

export * as EventLog from "./event-log.service";
