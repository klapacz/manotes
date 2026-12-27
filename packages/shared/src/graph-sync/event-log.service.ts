import { Array, Context, Effect, Layer, Option, Schema } from "effect";
import type { NonEmptyReadonlyArray } from "effect/Array";
import { Oplog } from "../oplog";
import { OplogDB } from "../oplog-db.service";
import { OplogTables } from "../oplog.tables";
import { OpRepo } from "../oplog/op.repo";
import { ParentRepo } from "../oplog/parent.repo";
import { GraphSyncMessages } from "./contract/messages";
import { MAX_EVENTS_PER_COMMIT } from "./contract/limits";
import { GraphSyncMachineErrors } from "./machine/errors";
import { GraphSyncEncryption } from "./encryption/service";
import { GraphSyncEncryptionSchema } from "./encryption/schema";

export const PUSH_BATCH_SIZE = MAX_EVENTS_PER_COMMIT;

export class Service extends Context.Service<Service>()("GraphSyncEventLogService", {
  make: Effect.gen(function* () {
    const db = yield* OplogDB.Service;
    const ops = yield* OpRepo.Service;
    const parents = yield* ParentRepo.Service;
    const oplog = yield* Oplog.Service;
    const encryption = yield* GraphSyncEncryption.Service;

    const ensureLastCommitSeqEquals = Effect.fn(
      "GraphSyncEventLogService.ensureLastCommitSeqEquals",
    )(function* (expected: number) {
      const actual = yield* ops.getLastCommitSeq();

      if (actual !== expected) {
        return yield* new GraphSyncMachineErrors.LastCommitSeqMismatchError({ expected, actual });
      }
    });

    const applyCommittedEvent = Effect.fnUntraced(function* (
      event: GraphSyncMessages.CommittedEvent,
    ) {
      const id = yield* Schema.decodeEffect(OplogTables.OpId)(event.id);
      const existing = Array.head(yield* ops.find({ filter: { opId: id } }).exec);

      yield* Option.match(existing, {
        onSome: Effect.fnUntraced(function* (op) {
          // Acknowledge a local operation without rewriting its parents.
          if (op.commitSeq === null) {
            return yield* ops.markCommitted({ opId: id, commitSeq: event.commitSeq });
          }

          if (op.commitSeq === event.commitSeq) return;

          return yield* new GraphSyncMachineErrors.CommittedEventConflictError({
            eventId: id,
            expectedCommitSeq: op.commitSeq,
            actualCommitSeq: event.commitSeq,
          });
        }),
        onNone: Effect.fnUntraced(function* () {
          // Replay the remote operation with the parents its author saw.
          const envelope = yield* GraphSyncEncryptionSchema.decodeEnvelope(event.payload);

          const { parentIds, ...body } = yield* encryption.decryptEventBody({
            id,
            createdAt: event.createdAt,
            streamRef: event.streamRef,
            envelope,
          });

          yield* oplog.append({
            op: { ...body, id, createdAt: event.createdAt, commitSeq: event.commitSeq },
            parentIds,
          });
        }),
      });
    });

    // A failed operation must roll back the whole batch, including the sync cursor.
    const applyCommittedEvents = Effect.fn("GraphSyncEventLogService.applyCommittedEvents")(
      function* (events: NonEmptyReadonlyArray<GraphSyncMessages.CommittedEvent>) {
        yield* Effect.forEach(
          events,
          Effect.fnUntraced(function* (event) {
            const lastCommitSeq = yield* ops.getLastCommitSeq();

            if (event.commitSeq <= lastCommitSeq) return;

            if (event.commitSeq !== lastCommitSeq + 1) {
              return yield* new GraphSyncMachineErrors.NextCommitSeqMismatchError({
                expected: lastCommitSeq + 1,
                actual: event.commitSeq,
              });
            }

            yield* applyCommittedEvent(event);
          }),
          { discard: true },
        );
      },
      db.transaction,
    );

    // Read one snapshot in localSeq order so every pending parent precedes its children.
    const readPending = Effect.fnUntraced(function* () {
      const pending = yield* ops.find({ filter: { pending: true }, limit: PUSH_BATCH_SIZE }).exec;

      if (!Array.isReadonlyArrayNonEmpty(pending)) return Option.none();

      const baseCommitSeq = yield* ops.getLastCommitSeq();
      const parentIdsByOp = yield* parents.findMany(pending.map((op) => op.id));

      return Option.some({ baseCommitSeq, pending, parentIdsByOp });
    }, db.transaction);

    const getPendingCommit = Effect.fn("GraphSyncEventLogService.getPendingCommit")(function* () {
      const batch = yield* readPending();

      if (Option.isNone(batch)) return Option.none();

      const events = yield* Effect.forEach(
        batch.value.pending,
        Effect.fnUntraced(function* (op) {
          const streamRef = yield* encryption.deriveBranchStreamRef(op.branchId);

          const envelope = yield* encryption.encryptEventBody({
            id: op.id,
            streamRef,
            createdAt: op.createdAt,
            body: GraphSyncEncryptionSchema.makeBody({
              op,
              parentIds: batch.value.parentIdsByOp.get(op.id) ?? [],
            }),
          });

          return new GraphSyncMessages.PendingEvent({
            id: op.id,
            streamRef,
            payload: yield* GraphSyncEncryptionSchema.encodeEnvelope(envelope),
            createdAt: op.createdAt,
          });
        }),
      );

      return Option.some({ baseCommitSeq: batch.value.baseCommitSeq, events });
    });

    return {
      applyCommittedEvents,
      ensureLastCommitSeqEquals,
      getLastCommitSeq: ops.getLastCommitSeq,
      getPendingCommit,
      streamHasPending: () => ops.streamHasPending(),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide([
      OplogDB.Service.layer,
      OpRepo.Service.layer,
      ParentRepo.Service.layer,
      Oplog.Service.layer,
      GraphSyncEncryption.Service.layer,
    ]),
  );
}

export * as GraphSyncEventLog from "./event-log.service";
