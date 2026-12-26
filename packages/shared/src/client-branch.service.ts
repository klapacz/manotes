import {
  Array,
  Boolean,
  Context,
  Data,
  Effect,
  Filter,
  Layer,
  Option,
  Order,
  Record,
  Schema,
  Stream,
  Struct,
  pipe,
} from "effect";
import * as Y from "yjs";
import { RecordDoc } from "./record/doc";
import { RecordDiffEngine, type RecordSnapshot } from "./record/diff";
import { RecordRevisions } from "./record/revisions";
import { toLocalDateString } from "./temporal/utils";
import { EventLog } from "./event-log.service";
import { EventRepo } from "./event.repo";
import { Oplog } from "./oplog";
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
    const events = yield* EventRepo.Service;
    const ops = yield* OpRepo.Service;
    const oplog = yield* Oplog.Service;

    const snapshot = Effect.fn("ClientBranch.snapshot")(function* (branchId: OplogTables.BranchId) {
      const baseLocalSeq = yield* events.getMaxLocalSeq();
      const mainHeads = yield* ops.findHeads({ branchId: EventRepo.mainBranchId });
      const clientHeads = yield* ops.findHeads({ branchId });
      const clientLocalSeq = yield* ops.getMaxLocalSeq({ branchId });

      return { baseLocalSeq, mainHeads, clientHeads, clientLocalSeq };
    }, db.transaction);

    const fork = Effect.fn("ClientBranch.fork")(function* (clientId: RecordSchema.Id) {
      const branchId = branchIdFor(clientId);
      const base = yield* snapshot(branchId);

      const draftEdits = yield* unmergedEdits({
        sourceHeads: base.clientHeads,
        targetHeads: base.mainHeads,
      });

      const buffered = yield* EventLog.makeBuffered({
        base: events,
        baseLocalSeq: base.baseLocalSeq,
        draftEdits,
      });

      const publish = Effect.fn("ClientBranch.publish")(function* () {
        const writes = yield* buffered.pendingWrites;

        if (writes.length === 0) return;

        // Only the first edit joins the heads seen at fork time. Later edits form a chain.
        yield* Effect.reduce(
          writes,
          () => Array.appendAll(base.mainHeads, base.clientHeads),
          Effect.fnUntraced(function* (parentIds, event) {
            const op = Edit.make({
              id: yield* decodeOpId(event.id),
              branchId,
              recordId: event.recordId,
              payload: event.payload,
              createdAt: event.createdAt,
              commitSeq: null,
            });

            yield* oplog.append({ op, parentIds });

            return [op.id];
          }),
        ).pipe(db.transaction);
      });

      return { layer: buffered.layer, publish };
    });

    const unmergedEdits = Effect.fnUntraced(function* (heads: {
      readonly sourceHeads: ReadonlyArray<OplogTables.OpId>;
      readonly targetHeads: ReadonlyArray<OplogTables.OpId>;
    }) {
      if (heads.sourceHeads.length === 0) return [];

      const opIds = yield* oplog.diff(heads);

      if (opIds.length === 0) return [];

      return yield* ops
        .find({ filter: { opIds, tag: "edit" } })
        .pipe(Effect.map(Array.filterMap(Filter.tagged("edit"))));
    });

    const streamPending = Effect.fn("ClientBranch.streamPending")(function* () {
      const activity = yield* ops.streamBranchActivity({ targetBranchId: EventRepo.mainBranchId });

      return activity.pipe(
        Stream.mapEffect(
          Effect.fnUntraced(function* (branches) {
            if (branches.length === 0) return [];

            const mainHeads = yield* ops.findHeads({ branchId: EventRepo.mainBranchId });
            const mainOps = new Set(yield* ops.history({ heads: mainHeads }));

            return yield* Effect.forEach(
              branches,
              Effect.fnUntraced(function* (branch) {
                if (!branch.branchId.startsWith(clientPrefix)) return Option.none();

                const id = branch.branchId.slice(clientPrefix.length);

                if (!id) return Option.none();

                const heads = yield* ops.findHeads({ branchId: branch.branchId });
                const hasUnmergedHeads = heads.some((head) => !mainOps.has(head));

                return hasUnmergedHeads ? Option.some(RecordSchema.Id.make(id)) : Option.none();
              }),
            ).pipe(Effect.map(Array.getSomes));
          }),
        ),
      );
    });

    const preview = Effect.fn("ClientBranch.preview")(function* (clientId: RecordSchema.Id) {
      const branchId = branchIdFor(clientId);
      const base = yield* snapshot(branchId);

      const edits = yield* unmergedEdits({
        sourceHeads: base.clientHeads,
        targetHeads: base.mainHeads,
      });

      // Watch the same cutoffs as the frozen diff, even if an edit arrives during replay.
      const clientSeq = yield* ops.streamBatchMaxLocalSeq({
        branchId,
        afterLocalSeq: base.clientLocalSeq,
      });

      if (edits.length === 0) {
        const dirty = clientSeq.pipe(
          Stream.map((clientSeq) => clientSeq > base.clientLocalSeq),
          Stream.changes,
        );

        return { review: Option.none(), dirty };
      }

      const mainSeq = yield* events.streamBatchMaxLocalSeq({
        afterLocalSeq: base.baseLocalSeq,
      });

      const dirty = Stream.zipLatest(mainSeq, clientSeq).pipe(
        Stream.map(
          ([mainSeq, clientSeq]) => mainSeq > base.baseLocalSeq || clientSeq > base.clientLocalSeq,
        ),
        Stream.changes,
      );

      // Numeric record IDs enumerate first in an object. Keep the order of the first edits.
      const groups = pipe(
        edits,
        Array.groupBy((edit) => edit.recordId),
        Record.values,
        Array.sortWith((group) => group[0].localSeq, Order.Number),
      );

      const mainEdits = yield* ops
        .find({
          filter: {
            tag: "edit",
            opIds: yield* ops.history({ heads: base.mainHeads }),
            recordIds: Array.map(groups, (group) => group[0].recordId),
          },
        })
        .pipe(Effect.map(Array.filterMap(Filter.tagged("edit"))));

      const mainEditsByRecord = Array.groupBy(mainEdits, (edit) => edit.recordId);

      const changes = yield* Effect.forEach(groups, (updates) => {
        const main = Record.get(mainEditsByRecord, updates[0].recordId).pipe(
          Option.getOrElse(() => []),
        );

        return previewRecord({ main, updates });
      }).pipe(Effect.map(Array.getSomes));

      // Capture the reviewed heads. Later agent runs stay pending, even if they arrive mid-review.
      const merge = Effect.fn("ClientBranch.merge")(function* () {
        const mainLocalSeq = yield* events.getMaxLocalSeq();

        if (mainLocalSeq !== base.baseLocalSeq) return MergeResult.Stale();

        yield* oplog.merge({
          sourceHeads: base.clientHeads,
          targetBranchId: EventRepo.mainBranchId,
        });

        return MergeResult.Merged();
      }, db.transaction);

      return { review: Option.some({ changes, merge }), dirty };
    });

    return { fork, streamPending, preview };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide([
      EventRepo.Service.layer,
      OpRepo.Service.layer,
      Oplog.Service.layer,
      OplogDB.Service.layer,
    ]),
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

const Edit = OplogTables.Op.cases.edit.mapFields(Struct.omit(["localSeq"]));

const decodeOpId = Schema.decodeEffect(OplogTables.OpId);

export * as ClientBranch from "./client-branch.service";
