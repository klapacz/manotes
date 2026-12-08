/**
 * Supervises the client graph sync session and retries after disconnects.
 */
import {
  Cause,
  Effect,
  Layer,
  Option,
  Predicate,
  Schedule,
  Context,
  SubscriptionRef,
} from "effect";
import { Socket } from "effect/socket";
import { Oplog } from "../oplog.service";
import { GraphSyncEventLog } from "./event-log.service";
import { Session } from "./machine/session";
import { GraphSyncStatus } from "./status";
import { SyncStatusCloud } from "./status.schema";

export class Service extends Context.Service<Service>()("GraphSyncService", {
  make: Effect.gen(function* () {
    const status = yield* GraphSyncStatus.Ref;
    const oplog = yield* Oplog.Service;

    const run = Effect.fn("GraphSyncService.run")(function* () {
      return yield* Session.run().pipe(
        Effect.provideService(Oplog.Service, oplog),
        Effect.tapCause(
          Effect.fn(function* (cause) {
            const syncState = Option.match(Cause.findErrorOption(cause), {
              onNone: () => "Disconnected" as const,
              onSome: (error) => {
                if (
                  Socket.SocketError.is(error) &&
                  Predicate.isTagged(error.reason, "SocketOpenError")
                ) {
                  return "Failed" as const;
                }

                return "Disconnected" as const;
              },
            });

            yield* Effect.logWarning(`Graph sync ${syncState}`, cause);
            yield* SubscriptionRef.update(status, (prev) => {
              return new SyncStatusCloud({
                mode: prev.mode,
                hasPending: prev.hasPending,
                syncState,
              });
            });
          }),
        ),
      );
    });

    const start = Effect.fn("GraphSyncService.start")(function* () {
      return yield* run().pipe(
        Effect.retry(
          Schedule.min([Schedule.exponential("250 millis"), Schedule.spaced("1 minute")]),
        ),
      );
    });

    return { run, start };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Oplog.Service.layer),
    Layer.provide(GraphSyncEventLog.Service.layer),
  );
}

export * as GraphSync from "./service";
