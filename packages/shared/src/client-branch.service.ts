import * as Model from "@manotes/model";
import {
  Array,
  Boolean,
  Context,
  Data,
  Effect,
  Layer,
  Option,
  Order,
  Record,
  Stream,
  Struct,
  pipe,
} from "effect";
import * as Y from "yjs";
import { Materializer } from "./materializer.service";
import { RecordRepo } from "./record.repo";
import { OpLogSrcBuffered } from "./op-log-src.buffered";
import { RecordDoc } from "./record/doc";
import { RecordDiffEngine, type RecordSnapshot } from "./record/diff";
import { RecordRevisions } from "./record/revisions";
import { toLocalDateString } from "./temporal/utils";
import { OpLog } from "./op-log.service";
import { OpGraph } from "./op-graph";
import { OplogDB } from "./oplog-db.service";
import { OpRepo } from "./oplog/op.repo";
import { OplogTables } from "./oplog.tables";

export type Change = {
  readonly recordId: Model.RecordId;
  readonly before: RecordSnapshot | null;
  readonly after: RecordSnapshot;
};

export type MergeResult = Data.TaggedEnum<{
  Merged: {};
  Stale: {};
}>;

export const MergeResult = Data.taggedEnum<MergeResult>();

const clientPrefix = "client:";

export const branchIdFor = (clientId: Model.RecordId) => {
  return OplogTables.BranchId.make(`${clientPrefix}${clientId}`);
};

export class Service extends Context.Service<Service>()("ClientBranch.Service", {
  make: Effect.gen(function* () {
    const db = yield* OplogDB.Service;
    const log = yield* OpLog.Service;
    const opRepo = yield* OpRepo.Service;
    const graph = yield* OpGraph.Service;

    const readBase = Effect.fnUntraced(function* (branchId: OplogTables.BranchId) {
      const baseLocalSeq = yield* log.getMaxLocalSeq().exec;
      const mainHeads = yield* opRepo.findHeads({ branchId: OpGraph.mainBranchId });
      const clientHeads = yield* opRepo.findHeads({ branchId });
      const clientLocalSeq = yield* opRepo.getMaxLocalSeq({ branchId }).exec;

      return { baseLocalSeq, mainHeads, clientHeads, clientLocalSeq };
    }, db.transaction);

    const snapshotFor = Effect.fn("ClientBranch.snapshotFor")(function* (clientId: Model.RecordId) {
      const branchId = branchIdFor(clientId);
      const base = yield* readBase(branchId);

      // The captured heads fix the history, so we can load ops outside the transaction.
      const draftOps = yield* unmergedRecordOps({
        sourceHeads: base.clientHeads,
        targetHeads: base.mainHeads,
      });

      return { branchId, ...base, draftOps } as const;
    });

    const fork = Effect.fn("ClientBranch.fork")(function* (clientId: Model.RecordId) {
      const snapshot = yield* snapshotFor(clientId);

      const buffered = yield* OpLogSrcBuffered.make({
        base: log,
        branchId: snapshot.branchId,
        baseLocalSeq: snapshot.baseLocalSeq,
        draftOps: snapshot.draftOps,
      });

      const publish = Effect.fn("ClientBranch.publish")(function* (
        writes: readonly OplogTables.RecordOp[],
      ) {
        if (writes.length === 0) return;

        // Only the first op joins the heads seen at fork time. Later ops form a chain.
        yield* Effect.reduce(
          writes,
          () => Array.appendAll(snapshot.mainHeads, snapshot.clientHeads),
          Effect.fnUntraced(function* (parentIds, write) {
            const op = Struct.omit(write, ["localSeq"]);
            yield* graph.append({ op, parentIds });

            return [op.id];
          }),
        ).pipe(db.transaction);
      });

      const preparePublish = Effect.fn("ClientBranch.preparePublish")(function* (
        access: Model.TargetFilter,
      ) {
        const writes = yield* buffered.pendingWrites;
        yield* checkWriteAccess({ access, writes });

        return { writes, publish: publish(writes) };
      });

      return { layer: buffered.writable, preparePublish };
    });

    const unmergedRecordOps = Effect.fnUntraced(function* (heads: {
      readonly sourceHeads: ReadonlyArray<OplogTables.OpId>;
      readonly targetHeads: ReadonlyArray<OplogTables.OpId>;
    }) {
      if (heads.sourceHeads.length === 0) return [];

      const opIds = yield* graph.diff(heads);

      if (opIds.length === 0) return [];

      return yield* opRepo.findRecordOps({ opIds });
    });

    const streamPending = () => {
      const activity = opRepo.listBranchActivity({ targetBranchId: OpGraph.mainBranchId }).stream;

      return activity.pipe(
        Stream.mapEffect(
          Effect.fnUntraced(function* (branches) {
            if (branches.length === 0) return [];

            const mainHeads = yield* opRepo.findHeads({ branchId: OpGraph.mainBranchId });
            const mainOps = new Set(yield* opRepo.history({ heads: mainHeads }));

            return yield* Effect.forEach(
              branches,
              Effect.fnUntraced(function* (branch) {
                if (!branch.branchId.startsWith(clientPrefix)) return Option.none();

                const id = branch.branchId.slice(clientPrefix.length);

                if (!id) return Option.none();

                const heads = yield* opRepo.findHeads({ branchId: branch.branchId });
                const hasUnmergedHeads = heads.some((head) => !mainOps.has(head));

                return hasUnmergedHeads ? Option.some(Model.RecordId.make(id)) : Option.none();
              }),
            ).pipe(Effect.map(Array.getSomes));
          }),
        ),
        Stream.withSpan("ClientBranch.streamPending"),
      );
    };

    const preview = Effect.fn("ClientBranch.preview")(function* (clientId: Model.RecordId) {
      const snapshot = yield* snapshotFor(clientId);

      // Watch the same cutoffs as the frozen diff, even if an op arrives during replay.
      const clientSeq = opRepo.getMaxLocalSeq({ branchId: snapshot.branchId }).stream;

      if (snapshot.draftOps.length === 0) {
        const dirty = clientSeq.pipe(
          Stream.map((clientSeq) => clientSeq > snapshot.clientLocalSeq),
          Stream.changes,
        );

        return { review: Option.none(), dirty };
      }

      const mainSeq = log.getMaxLocalSeq().stream;

      const dirty = Stream.zipLatest(mainSeq, clientSeq).pipe(
        Stream.map(([mainSeq, clientSeq]) => {
          return mainSeq > snapshot.baseLocalSeq || clientSeq > snapshot.clientLocalSeq;
        }),
        Stream.changes,
      );

      // Numeric record IDs enumerate first in an object. Keep the order of the first ops.
      const groups = pipe(
        snapshot.draftOps,
        Array.groupBy((op) => op.recordId),
        Record.values,
        Array.sortWith((group) => group[0].localSeq, Order.Number),
      );

      const mainOps = yield* opRepo.findRecordOps({
        opIds: yield* opRepo.history({ heads: snapshot.mainHeads }),
        recordIds: Array.map(groups, (group) => group[0].recordId),
      });

      const mainOpsByRecord = Array.groupBy(mainOps, (op) => op.recordId);

      const changes = yield* Effect.forEach(groups, (updates) => {
        const main = Record.get(mainOpsByRecord, updates[0].recordId).pipe(
          Option.getOrElse(() => []),
        );

        return previewRecord({ main, updates });
      }).pipe(Effect.map(Array.getSomes));

      // Capture the reviewed heads. Later agent runs stay pending, even if they arrive mid-review.
      const merge = Effect.fn("ClientBranch.merge")(function* () {
        const mainLocalSeq = yield* log.getMaxLocalSeq().exec;

        if (mainLocalSeq !== snapshot.baseLocalSeq) return MergeResult.Stale();

        yield* graph.merge({
          sourceHeads: snapshot.clientHeads,
          targetBranchId: OpGraph.mainBranchId,
        });

        return MergeResult.Merged();
      }, db.transaction);

      const buffered = yield* OpLogSrcBuffered.make({
        base: log,
        branchId: snapshot.branchId,
        baseLocalSeq: snapshot.baseLocalSeq,
        draftOps: snapshot.draftOps,
      });

      return { review: Option.some({ changes, merge, layer: buffered.readOnly }), dirty };
    });

    return { fork, streamPending, preview };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide([OpLog.main, OpRepo.Service.layer, OpGraph.Service.layer, OplogDB.Service.layer]),
  );
}

export class WriteAccessDenied extends Data.TaggedError("ClientBranch.WriteAccessDenied")<{}> {
  override get message() {
    return "A changed record is outside the client's access filter. No changes were published.";
  }
}

const checkWriteAccess = Effect.fn("ClientBranch.checkWriteAccess")(function* (input: {
  readonly access: Model.TargetFilter;
  readonly writes: readonly OplogTables.RecordOp[];
}) {
  if (input.access.length === 0) return;

  const ids = Array.dedupe(Array.map(input.writes, (write) => write.recordId));

  if (!Array.isReadonlyArrayNonEmpty(ids)) return;

  // Check the final draft, including buffered writes from interrupted host calls.
  const materializer = yield* Materializer.Service;
  yield* materializer.catchUp();

  const records = yield* RecordRepo.Service;
  const allowed = yield* records.listIds({ filter: input.access, ids });

  if (allowed.length !== ids.length) return yield* new WriteAccessDenied();
});

export type Fork = Effect.Success<ReturnType<(typeof Service)["Service"]["fork"]>>;

const previewRecord = Effect.fn("ClientBranch.previewRecord")(function* (input: {
  readonly main: ReadonlyArray<OplogTables.RecordOp>;
  readonly updates: Array.NonEmptyReadonlyArray<OplogTables.RecordOp>;
}) {
  const yDoc = yield* Effect.acquireRelease(
    Effect.sync(() => RecordDoc.make().doc),
    (doc) => Effect.sync(() => doc.destroy()),
  );

  const first = input.main[0] ?? input.updates[0];
  const createdDate = toLocalDateString(first.createdAt);

  for (const op of input.main) Y.applyUpdate(yDoc, op.payload);

  const before = yield* Boolean.match(input.main.length > 0, {
    onTrue: () => RecordRevisions.takeSnapshot({ yDoc, createdDate }),
    onFalse: () => Effect.succeed(null),
  });

  for (const op of input.updates) Y.applyUpdate(yDoc, op.payload);
  const after = yield* RecordRevisions.takeSnapshot({ yDoc, createdDate });

  if (before && RecordDiffEngine.snapshotEquals(before, after)) return Option.none();

  return Option.some<Change>({ recordId: input.updates[0].recordId, before, after });
}, Effect.scoped);

export * as ClientBranch from "./client-branch.service";
