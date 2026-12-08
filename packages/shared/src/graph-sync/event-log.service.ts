/**
 * Wraps local op-log reads and writes used by graph sync.
 */
import { Array, Context, Effect, Layer, Match, Option, pipe } from "effect";
import type { NonEmptyReadonlyArray } from "effect/Array";
import { OplogDB } from "../oplog-db.service";
import { Oplog } from "../oplog.service";
import { MAX_EVENTS_PER_COMMIT } from "./contract/limits";
import { GraphSyncMessages } from "./contract/messages";
import { GraphSyncEncryptionSchema } from "./encryption/schema";
import { GraphSyncEncryption } from "./encryption/service";
import { GraphSyncMachineErrors } from "./machine/errors";

export const PUSH_BATCH_SIZE = MAX_EVENTS_PER_COMMIT;

export class Service extends Context.Service<Service>()("GraphSyncEventLogService", {
  make: Effect.gen(function* () {
    const db = yield* OplogDB.Service;
    const oplog = yield* Oplog.Service;
    const graphSyncEncryption = yield* GraphSyncEncryption.Service;

    const getLastCommitSeq = Effect.fn("GraphSyncEventLogService.getLastCommitSeq")(function* () {
      return yield* oplog.getLastCommitSeq();
    });

    const ensureLastCommitSeqEquals = Effect.fn(
      "GraphSyncEventLogService.ensureLastCommitSeqEquals",
    )(function* (expected: number) {
      const actual = yield* getLastCommitSeq();

      if (actual !== expected) {
        return yield* new GraphSyncMachineErrors.LastCommitSeqMismatchError({
          expected,
          actual,
        });
      }
    });

    /**
     * Applies a validated contiguous committed suffix to the local op log.
     *
     * Committed rows must stay a gap-free prefix locally because reconnect
     * state is derived from `max(commitSeq)`.
     */
    const applyCommittedEvents = Effect.fn("GraphSyncEventLogService.applyCommittedEvents")(
      function* (events: NonEmptyReadonlyArray<GraphSyncMessages.CommittedEvent>) {
        const lastCommitSeq = yield* getLastCommitSeq();

        const unappliedEvents = pipe(
          events,
          Array.dropWhile((event) => event.commitSeq <= lastCommitSeq),
        );

        if (!Array.isReadonlyArrayNonEmpty(unappliedEvents)) return;

        yield* db.transaction(
          Effect.forEach(
            unappliedEvents,
            (event) => {
              return Effect.gen(function* () {
                const lastCommitSeq = yield* getLastCommitSeq();

                if (event.commitSeq <= lastCommitSeq) return;

                if (event.commitSeq !== lastCommitSeq + 1) {
                  return yield* new GraphSyncMachineErrors.NextCommitSeqMismatchError({
                    expected: lastCommitSeq + 1,
                    actual: event.commitSeq,
                  });
                }

                const existing = yield* oplog.findByOpId(event.id);

                yield* Option.match(existing, {
                  onSome: Effect.fnUntraced(function* (existing) {
                    // Local optimistic writes reuse the same op id, so a commit
                    // ack turns the pending row into a committed one in place.
                    if (existing.commitSeq === null) {
                      return yield* oplog.markCommitted({
                        opId: event.id,
                        commitSeq: event.commitSeq,
                      });
                    }

                    if (existing.commitSeq !== event.commitSeq) {
                      return yield* new GraphSyncMachineErrors.CommittedEventConflictError({
                        eventId: event.id,
                        expectedCommitSeq: existing.commitSeq,
                        actualCommitSeq: event.commitSeq,
                      });
                    }
                  }),
                  onNone: Effect.fnUntraced(function* () {
                    const envelope = yield* GraphSyncEncryptionSchema.decodeEnvelope(
                      new Uint8Array(event.payload),
                    );

                    const decrypted = yield* graphSyncEncryption.decryptEventBody({
                      id: event.id,
                      streamRef: event.streamRef,
                      createdAt: event.createdAt,
                      envelope,
                    });

                    yield* oplog.appendRemoteOp(toRemoteOpInput(event, decrypted));
                  }),
                });
              });
            },
            { discard: true },
          ),
        );
      },
    );

    /**
     * Builds the next commit batch from local rows that are still missing a
     * `commitSeq`, using the current committed prefix as `baseCommitSeq`.
     */
    const getPendingCommit = Effect.fn("GraphSyncEventLogService.getPendingCommit")(function* () {
      const pending = yield* oplog.findPendingOps(PUSH_BATCH_SIZE);

      if (!Array.isReadonlyArrayNonEmpty(pending)) return Option.none();

      const baseCommitSeq = yield* oplog.getLastCommitSeq();

      const events = yield* Effect.forEach(
        pending,
        Effect.fnUntraced(function* (op) {
          const body = yield* toEncryptionBody(op);
          const streamRef = yield* graphSyncEncryption.deriveOpStreamRef(body);

          const encryptedPayload = yield* graphSyncEncryption.encryptEventBody({
            id: op.id,
            streamRef,
            createdAt: op.createdAt,
            body,
          });

          const encodedEnvelope = yield* GraphSyncEncryptionSchema.encodeEnvelope(encryptedPayload);

          return new GraphSyncMessages.PendingEvent({
            id: op.id,
            streamRef,
            payload: encodedEnvelope,
            createdAt: op.createdAt,
          });
        }),
      );

      return Option.some({
        baseCommitSeq,
        events,
      });
    });

    return {
      applyCommittedEvents,
      ensureLastCommitSeqEquals,
      getLastCommitSeq,
      getPendingCommit,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(OplogDB.Service.layer),
    Layer.provide(Oplog.Service.layer),
    Layer.provide(GraphSyncEncryption.Service.layer),
  );
}

function toEncryptionBody(op: Oplog.OpWithParents) {
  return Match.value(op._tag).pipe(
    Match.when("event", () => {
      if (op.recordId === null || op.payload === null) {
        return Effect.fail(
          new GraphSyncEncryption.EventEncryptionError({
            cause: new Error(`Op ${op.id} ("event") is missing recordId or payload`),
          }),
        );
      }

      return Effect.succeed<GraphSyncEncryptionSchema.Body>(
        GraphSyncEncryptionSchema.BodySchema.cases.event.make({
          branchId: op.branchId,
          parents: op.parents,
          recordId: op.recordId,
          payload: op.payload,
        }),
      );
    }),
    Match.when("merge", () => {
      return Effect.succeed<GraphSyncEncryptionSchema.Body>(
        GraphSyncEncryptionSchema.BodySchema.cases.merge.make({
          branchId: op.branchId,
          parents: op.parents,
        }),
      );
    }),
    Match.when("abandon", () => {
      return Effect.succeed<GraphSyncEncryptionSchema.Body>(
        GraphSyncEncryptionSchema.BodySchema.cases.abandon.make({
          branchId: op.branchId,
          parents: op.parents,
        }),
      );
    }),
    Match.exhaustive,
  );
}

function toRemoteOpInput(
  event: GraphSyncMessages.CommittedEvent,
  body: GraphSyncEncryptionSchema.Body,
): Oplog.AppendRemoteOpInput {
  return Match.value(body).pipe(
    Match.tag("event", (body) => {
      return Oplog.AppendRemoteOpInput.event({
        id: event.id,
        commitSeq: event.commitSeq,
        branchId: body.branchId,
        parents: body.parents,
        recordId: body.recordId,
        payload: body.payload,
        createdAt: event.createdAt,
      });
    }),
    Match.tag("merge", (body) => {
      return Oplog.AppendRemoteOpInput.merge({
        id: event.id,
        commitSeq: event.commitSeq,
        branchId: body.branchId,
        parents: body.parents,
        createdAt: event.createdAt,
      });
    }),
    Match.tag("abandon", (body) => {
      return Oplog.AppendRemoteOpInput.abandon({
        id: event.id,
        commitSeq: event.commitSeq,
        branchId: body.branchId,
        parents: body.parents,
        createdAt: event.createdAt,
      });
    }),
    Match.exhaustive,
  );
}

export * as GraphSyncEventLog from "./event-log.service";
