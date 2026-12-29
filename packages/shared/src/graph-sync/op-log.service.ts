import { Array, Context, Effect, Layer, Option, Schema } from "effect";
import type { NonEmptyReadonlyArray } from "effect/Array";
import { GraphSyncContext } from "./context";
import { OpGraph } from "../op-graph";
import { OplogDB } from "../oplog-db.service";
import { OplogTables } from "../oplog.tables";
import { OpRepo } from "../oplog/op.repo";
import { ParentRepo } from "../oplog/parent.repo";
import { GraphSyncMessages } from "./contract/messages";
import { MAX_OPS_PER_COMMIT } from "./contract/limits";
import { GraphSyncMachineErrors } from "./machine/errors";
import { GraphSyncEncryption } from "./encryption/service";
import { GraphSyncEncryptionSchema } from "./encryption/schema";

export const PUSH_BATCH_SIZE = MAX_OPS_PER_COMMIT;

export class Service extends Context.Service<Service>()("GraphSyncOpLog.Service", {
  make: Effect.gen(function* () {
    const db = yield* OplogDB.Service;
    const opRepo = yield* OpRepo.Service;
    const parents = yield* ParentRepo.Service;
    const graph = yield* OpGraph.Service;
    const sync = yield* GraphSyncContext.Context;
    const encryption = yield* GraphSyncEncryption.Service;

    const ensureLastCommitSeqEquals = Effect.fn("GraphSyncOpLog.ensureLastCommitSeqEquals")(
      function* (expected: number) {
        const actual = yield* opRepo.getLastCommitSeq();

        if (actual !== expected) {
          return yield* new GraphSyncMachineErrors.LastCommitSeqMismatchError({ expected, actual });
        }
      },
    );

    const applyCommittedOp = Effect.fnUntraced(function* (
      committed: GraphSyncMessages.CommittedOp,
    ) {
      const id = yield* Schema.decodeEffect(OplogTables.OpId)(committed.id);
      const existing = Array.head(yield* opRepo.find({ filter: { opId: id } }).exec);

      yield* Option.match(existing, {
        onSome: Effect.fnUntraced(function* (op) {
          // Acknowledge a local operation without rewriting its parents.
          if (op.commitSeq === null) {
            return yield* opRepo.markCommitted({ opId: id, commitSeq: committed.commitSeq });
          }

          if (op.commitSeq === committed.commitSeq) return;

          return yield* new GraphSyncMachineErrors.CommittedOpConflictError({
            opId: id,
            expectedCommitSeq: op.commitSeq,
            actualCommitSeq: committed.commitSeq,
          });
        }),
        onNone: Effect.fnUntraced(function* () {
          // Replay the remote operation with the parents its author saw.
          const envelope = yield* GraphSyncEncryptionSchema.decodeEnvelope(committed.payload);

          const { parentIds, ...body } = yield* encryption.decryptOpBody({
            id,
            createdAt: committed.createdAt,
            streamRef: committed.streamRef,
            envelope,
          });

          yield* graph.append({
            op: { ...body, id, createdAt: committed.createdAt, commitSeq: committed.commitSeq },
            parentIds,
          });
        }),
      });
    });

    // A failed operation must roll back the whole batch, including the sync cursor.
    const applyCommittedOps = Effect.fn("GraphSyncOpLog.applyCommittedOps")(function* (
      ops: NonEmptyReadonlyArray<GraphSyncMessages.CommittedOp>,
    ) {
      yield* Effect.forEach(
        ops,
        Effect.fnUntraced(function* (committed) {
          const lastCommitSeq = yield* opRepo.getLastCommitSeq();

          if (committed.commitSeq <= lastCommitSeq) return;

          if (committed.commitSeq !== lastCommitSeq + 1) {
            return yield* new GraphSyncMachineErrors.NextCommitSeqMismatchError({
              expected: lastCommitSeq + 1,
              actual: committed.commitSeq,
            });
          }

          yield* applyCommittedOp(committed);
        }),
        { discard: true },
      );
    }, db.transaction);

    // Read one snapshot in localSeq order so every pending parent precedes its children.
    const readPending = Effect.fnUntraced(function* () {
      const pending = yield* opRepo.find({ filter: { pending: true }, limit: PUSH_BATCH_SIZE })
        .exec;

      if (!Array.isReadonlyArrayNonEmpty(pending)) return Option.none();

      const baseCommitSeq = yield* opRepo.getLastCommitSeq();
      const parentIdsByOp = yield* parents.findMany(pending.map((op) => op.id));

      return Option.some({ baseCommitSeq, pending, parentIdsByOp });
    }, db.transaction);

    const getPendingCommit = Effect.fn("GraphSyncOpLog.getPendingCommit")(function* () {
      const batch = yield* readPending();

      if (Option.isNone(batch)) return Option.none();

      const ops = yield* Effect.forEach(
        batch.value.pending,
        Effect.fnUntraced(function* (op) {
          // Publish immutable bytes before the batch can leave this device.
          if (OplogTables.Op.guards.upload(op)) yield* sync.publishFile(op.recordId);

          const streamRef = yield* encryption.deriveBranchStreamRef(op.branchId);

          const envelope = yield* encryption.encryptOpBody({
            id: op.id,
            streamRef,
            createdAt: op.createdAt,
            body: GraphSyncEncryptionSchema.makeBody({
              op,
              parentIds: batch.value.parentIdsByOp.get(op.id) ?? [],
            }),
          });

          return new GraphSyncMessages.PendingOp({
            id: op.id,
            streamRef,
            payload: yield* GraphSyncEncryptionSchema.encodeEnvelope(envelope),
            createdAt: op.createdAt,
          });
        }),
      );

      return Option.some({ baseCommitSeq: batch.value.baseCommitSeq, ops });
    });

    return {
      applyCommittedOps,
      ensureLastCommitSeqEquals,
      getLastCommitSeq: opRepo.getLastCommitSeq,
      getPendingCommit,
      hasPending: () => opRepo.hasPending(),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide([
      OplogDB.Service.layer,
      OpRepo.Service.layer,
      ParentRepo.Service.layer,
      OpGraph.Service.layer,
      GraphSyncEncryption.Service.layer,
    ]),
  );
}

export * as GraphSyncOpLog from "./op-log.service";
