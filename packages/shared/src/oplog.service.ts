import {
  Array,
  Context,
  Data,
  Effect,
  Layer,
  Option,
  pipe,
  Schema,
  Types,
  type DateTime,
} from "effect";
import { nanoid } from "nanoid";
import { LibOption } from "./effect/option";
import { OplogBranchHeadRepo } from "./oplog/branch-head.repo";
import { OplogDagRepo } from "./oplog/dag.repo";
import { OplogOpParentRepo } from "./oplog/op-parent.repo";
import { OplogOpRepo } from "./oplog/op.repo";
import { OplogDB } from "./oplog-db.service";
import { OplogTables } from "./oplog.tables";
import { RecordSchema } from "./record.schema";

export type Op = OplogOpRepo.Op;

export type OpWithParents = Op & {
  readonly parents: ReadonlyArray<string>;
};

type RemoteMetaOp = {
  readonly id: string;
  readonly commitSeq: number;
  readonly branchId: string;
  readonly parents: ReadonlyArray<string>;
  readonly createdAt: DateTime.Utc;
  readonly recordId?: undefined;
  readonly payload?: undefined;
};

type RemoteDataOp = Types.MergeRight<
  RemoteMetaOp,
  {
    readonly recordId: RecordSchema.Id;
    readonly payload: Uint8Array;
  }
>;

export type AppendRemoteOpInput = Data.TaggedEnum<{
  merge: RemoteMetaOp;
  abandon: RemoteMetaOp;
  event: RemoteDataOp;
}>;

export const AppendRemoteOpInput = Data.taggedEnum<AppendRemoteOpInput>();

type LocalMetaOp = {
  readonly id?: string | undefined;
  readonly commitSeq?: number | undefined;
  readonly branchId: string;
  readonly parents: ReadonlyArray<string>;
  readonly createdAt: DateTime.Utc;
  readonly recordId?: undefined;
  readonly payload?: undefined;
};

type LocalDataOp = Types.MergeRight<
  LocalMetaOp,
  {
    readonly parents?: ReadonlyArray<string> | undefined;
    readonly recordId: RecordSchema.Id;
    readonly payload: Uint8Array;
  }
>;

export type AppendOpInput = Data.TaggedEnum<{
  merge: LocalMetaOp;
  abandon: LocalMetaOp;
  event: LocalDataOp;
}>;

export const AppendOpInput = Data.taggedEnum<AppendOpInput>();

export interface ImportEventInput {
  readonly id: string;
  readonly recordId: RecordSchema.Id;
  readonly payload: Uint8Array;
  readonly createdAt: DateTime.Utc;
}

export class Service extends Context.Service<Service>()("Oplog.Service", {
  make: Effect.gen(function* () {
    const db = yield* OplogDB.Service;
    const opRepo = yield* OplogOpRepo.Service;
    const parentRepo = yield* OplogOpParentRepo.Service;
    const headRepo = yield* OplogBranchHeadRepo.Service;
    const dagRepo = yield* OplogDagRepo.Service;

    /**
     * Atomically inserts an op, records its parent edges, retires superseded
     * same-branch heads, and promotes the new op to head unless a same-branch
     * child already arrived out of order. Idempotent by op `id`.
     */
    const appendOp = Effect.fn("Oplog.appendOp")(function* (input: AppendOpInput) {
      const id = input.id ?? nanoid();

      const existing = yield* opRepo.findById(id);

      if (Option.isSome(existing)) return existing.value;

      const recordId = yield* Option.fromUndefinedOr(input.recordId).pipe(
        LibOption.mapEffect(Schema.decodeEffect(RecordSchema.CreateId)),
        Effect.map(Option.getOrNull),
      );

      const op = yield* opRepo.insert({
        id,
        _tag: input._tag,
        commitSeq: input.commitSeq ?? null,
        branchId: input.branchId,
        recordId,
        payload: input.payload ?? null,
        createdAt: input.createdAt,
      });

      const resolvedParents = yield* Option.fromUndefinedOr(input.parents).pipe(
        Option.match({
          onNone: () => headRepo.findLive(input.branchId),
          onSome: (parents) => Effect.succeed(Array.dedupe(parents)),
        }),
      );

      if (resolvedParents.length > 0) {
        yield* parentRepo.insert(
          Array.map(resolvedParents, (parentId) => ({ opId: op.id, parentId })),
        );
        yield* headRepo.remove(op.branchId, resolvedParents);
      }

      const superseded = yield* parentRepo.hasSameBranchChild({
        branchId: op.branchId,
        opId: op.id,
      });

      if (!superseded) {
        yield* headRepo.insert({
          branchId: op.branchId,
          opId: op.id,
          abandoned: AppendOpInput.$is("abandon")(input),
        });
      }

      return op;
    }, db.transaction);

    const appendRemoteOp = Effect.fn("Oplog.appendRemoteOp")(function* (
      input: AppendRemoteOpInput,
    ) {
      return yield* appendOp(input);
    });

    const importMainEvents = Effect.fn("Oplog.importMainEvents")(function* (
      events: ReadonlyArray<ImportEventInput>,
    ) {
      if (events.length === 0) return 0;

      const rows = yield* Effect.forEach(
        events,
        Effect.fnUntraced(function* (event) {
          const recordId = yield* Schema.decodeEffect(RecordSchema.CreateId)(event.recordId);

          return {
            id: event.id,
            commitSeq: null,
            branchId: OplogTables.MAIN_BRANCH,
            _tag: OplogTables.OpTag.make("event"),
            recordId,
            payload: event.payload,
            createdAt: event.createdAt,
          } satisfies OplogOpRepo.InsertRow;
        }),
      );

      const initialHeads = yield* headRepo.findLive(OplogTables.MAIN_BRANCH);
      const insertedIds = yield* opRepo.insertIgnoreConflict(rows);

      if (!Array.isReadonlyArrayNonEmpty(insertedIds)) return 0;

      const [firstId, ...restIds] = insertedIds;

      const parentEdges: ReadonlyArray<OplogOpParentRepo.Edge> = [
        ...Array.map(initialHeads, (parentId) => ({ opId: firstId, parentId })),
        ...Array.map(Array.zip(insertedIds, restIds), ([parentId, opId]) => ({ opId, parentId })),
      ];

      if (parentEdges.length > 0) yield* parentRepo.insert(parentEdges);

      if (initialHeads.length > 0) yield* headRepo.remove(OplogTables.MAIN_BRANCH, initialHeads);

      yield* headRepo.insert({
        branchId: OplogTables.MAIN_BRANCH,
        opId: Array.lastNonEmpty(insertedIds),
        abandoned: false,
      });

      return insertedIds.length;
    }, db.transaction);

    const findPendingOps = Effect.fn("Oplog.findPendingOps")(function* (limit: number) {
      const ops = yield* opRepo.findPending(limit);

      if (ops.length === 0) return Array.empty<OpWithParents>();

      const parentRows = yield* parentRepo.findByOpIds(Array.map(ops, (op) => op.id));
      const parentsByOpId = Array.groupBy(parentRows, (row) => row.opId);

      return Array.map(ops, (op): OpWithParents => ({
        ...op,
        parents: Array.map(parentsByOpId[op.id] ?? [], (row) => row.parentId),
      }));
    });

    const findUnmergedOps = Effect.fn("Oplog.findUnmergedOps")(function* (
      sourceBranchId: string,
      targetBranchId: string,
    ) {
      if (sourceBranchId === targetBranchId) return Array.empty<Op>();

      const candidates = yield* dagRepo.findCandidateOps({ sourceBranchId, targetBranchId });

      if (candidates.length === 0) return Array.empty<Op>();

      const mergedIds = yield* dagRepo.findMergedOpIds({
        startOpIds: Array.map(candidates, (op) => op.id),
        targetBranchId,
      });

      return Array.filter(candidates, (op) => !mergedIds.has(op.id));
    });

    const listOpenBranches = Effect.fn("Oplog.listOpenBranches")(function* (
      targetBranchId: string,
    ) {
      const liveHeads = yield* headRepo.findLiveExcludingBranch(targetBranchId);

      if (liveHeads.length === 0) return Array.empty<string>();

      const mergedIds = yield* dagRepo.findMergedOpIds({
        startOpIds: Array.map(liveHeads, (head) => head.opId),
        targetBranchId,
      });

      return pipe(
        liveHeads,
        Array.filter((head) => !mergedIds.has(head.opId)),
        Array.map((head) => head.branchId),
        Array.dedupe,
      );
    });

    return {
      appendOp,
      appendRemoteOp,
      findByOpId: opRepo.findById,
      findLiveHeads: headRepo.findLive,
      findParents: parentRepo.findByOpId,
      findPendingOps,
      findUnmergedOps,
      getLastCommitSeq: opRepo.getLastCommitSeq,
      importMainEvents,
      listOpenBranches,
      markCommitted: opRepo.markCommitted,
      streamHasPending: opRepo.streamHasPending,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(OplogDB.Service.layer),
    Layer.provide(OplogOpRepo.Service.layer),
    Layer.provide(OplogOpParentRepo.Service.layer),
    Layer.provide(OplogBranchHeadRepo.Service.layer),
    Layer.provide(OplogDagRepo.Service.layer),
  );
}

export * as Oplog from "./oplog.service";
