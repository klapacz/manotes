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
import { OpLogSrcBuffered } from "./op-log-src.buffered";
import { EffectTag } from "./effect/tag";
import { RecordDoc } from "./record/doc";
import { RecordDiffEngine, type RecordSnapshot } from "./record/diff";
import { RecordRevisions } from "./record/revisions";
import { toLocalDateString } from "./temporal/utils";
import { OpLog } from "./op-log.service";
import { OpGraph } from "./op-graph";
import { OplogDB } from "./oplog-db.service";
import { OpRepo } from "./oplog/op.repo";
import { OplogTables } from "./oplog.tables";
import { RecordSchema } from "./record.schema";

export type Change = {
  readonly recordId: RecordSchema.Id;
  readonly before: RecordSnapshot | null;
  readonly after: RecordSnapshot;
};

export type MergeResult = Data.TaggedEnum<{
  Merged: {};
  Stale: {};
}>;

export const MergeResult = Data.taggedEnum<MergeResult>();

const clientPrefix = "client:";

export const branchIdFor = (clientId: RecordSchema.Id) => {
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

    const snapshotFor = Effect.fn("ClientBranch.snapshotFor")(function* (
      clientId: RecordSchema.Id,
    ) {
      const branchId = branchIdFor(clientId);
      const base = yield* readBase(branchId);

      // The captured heads fix the history, so we can load edits outside the transaction.
      const draftEdits = yield* unmergedEdits({
        sourceHeads: base.clientHeads,
        targetHeads: base.mainHeads,
      });

      return { branchId, ...base, draftEdits } as const;
    });

    const fork = Effect.fn("ClientBranch.fork")(function* (clientId: RecordSchema.Id) {
      const snapshot = yield* snapshotFor(clientId);

      const buffered = yield* OpLogSrcBuffered.make({
        base: log,
        branchId: snapshot.branchId,
        baseLocalSeq: snapshot.baseLocalSeq,
        draftEdits: snapshot.draftEdits,
      });

      const publish = Effect.fn("ClientBranch.publish")(function* () {
        const writes = yield* buffered.pendingWrites;

        if (writes.length === 0) return;

        // Only the first edit joins the heads seen at fork time. Later edits form a chain.
        yield* Effect.reduce(
          writes,
          () => Array.appendAll(snapshot.mainHeads, snapshot.clientHeads),
          Effect.fnUntraced(function* (parentIds, edit) {
            const op = Struct.omit(edit, ["localSeq"]);
            yield* graph.append({ op, parentIds });

            return [op.id];
          }),
        ).pipe(db.transaction);
      });

      return { layer: buffered.writable, publish };
    });

    const unmergedEdits = Effect.fnUntraced(function* (heads: {
      readonly sourceHeads: ReadonlyArray<OplogTables.OpId>;
      readonly targetHeads: ReadonlyArray<OplogTables.OpId>;
    }) {
      if (heads.sourceHeads.length === 0) return [];

      const opIds = yield* graph.diff(heads);

      if (opIds.length === 0) return [];

      return yield* opRepo
        .find({ filter: { opIds, tag: "edit" } })
        .exec.pipe(EffectTag.filter("edit"));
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

                return hasUnmergedHeads ? Option.some(RecordSchema.Id.make(id)) : Option.none();
              }),
            ).pipe(Effect.map(Array.getSomes));
          }),
        ),
        Stream.withSpan("ClientBranch.streamPending"),
      );
    };

    const preview = Effect.fn("ClientBranch.preview")(function* (clientId: RecordSchema.Id) {
      const snapshot = yield* snapshotFor(clientId);

      // Watch the same cutoffs as the frozen diff, even if an edit arrives during replay.
      const clientSeq = opRepo.getMaxLocalSeq({ branchId: snapshot.branchId }).stream;

      if (snapshot.draftEdits.length === 0) {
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

      // Numeric record IDs enumerate first in an object. Keep the order of the first edits.
      const groups = pipe(
        snapshot.draftEdits,
        Array.groupBy((edit) => edit.recordId),
        Record.values,
        Array.sortWith((group) => group[0].localSeq, Order.Number),
      );

      const mainEdits = yield* opRepo
        .find({
          filter: {
            tag: "edit",
            opIds: yield* opRepo.history({ heads: snapshot.mainHeads }),
            recordIds: Array.map(groups, (group) => group[0].recordId),
          },
        })
        .exec.pipe(EffectTag.filter("edit"));

      const mainEditsByRecord = Array.groupBy(mainEdits, (edit) => edit.recordId);

      const changes = yield* Effect.forEach(groups, (updates) => {
        const main = Record.get(mainEditsByRecord, updates[0].recordId).pipe(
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
        draftEdits: snapshot.draftEdits,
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

export type Fork = Effect.Success<ReturnType<(typeof Service)["Service"]["fork"]>>;

const previewRecord = Effect.fn("ClientBranch.previewRecord")(function* (input: {
  readonly main: ReadonlyArray<OplogTables.EditOp>;
  readonly updates: Array.NonEmptyReadonlyArray<OplogTables.EditOp>;
}) {
  const yDoc = yield* Effect.acquireRelease(
    Effect.sync(() => RecordDoc.make().doc),
    (doc) => Effect.sync(() => doc.destroy()),
  );

  const first = input.main[0] ?? input.updates[0];
  const createdDate = toLocalDateString(first.createdAt);

  for (const edit of input.main) Y.applyUpdate(yDoc, edit.payload);

  const before = yield* Boolean.match(input.main.length > 0, {
    onTrue: () => RecordRevisions.takeSnapshot({ yDoc, createdDate }),
    onFalse: () => Effect.succeed(null),
  });

  for (const edit of input.updates) Y.applyUpdate(yDoc, edit.payload);
  const after = yield* RecordRevisions.takeSnapshot({ yDoc, createdDate });

  if (before && RecordDiffEngine.snapshotEquals(before, after)) return Option.none();

  return Option.some<Change>({ recordId: input.updates[0].recordId, before, after });
}, Effect.scoped);

export * as ClientBranch from "./client-branch.service";
