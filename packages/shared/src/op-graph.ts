import type * as Model from "@manotes/model";
import { Array, Context, DateTime, Effect, Equal, Layer, Option, Struct } from "effect";
import { EffectTag } from "./effect/tag";
import { OplogDB } from "./oplog-db.service";
import { OplogTables } from "./oplog.tables";
import { OpRepo } from "./oplog/op.repo";
import { ParentRepo } from "./oplog/parent.repo";

export const mainBranchId = OplogTables.BranchId.make("main");

export class Service extends Context.Service<Service>()("OpGraph.Service", {
  make: Effect.gen(function* () {
    const db = yield* OplogDB.Service;
    const opRepo = yield* OpRepo.Service;
    const parents = yield* ParentRepo.Service;

    const insertWithParents = Effect.fnUntraced(function* ({
      op,
      parentIds,
    }: {
      readonly op: OpRepo.Insert;
      readonly parentIds: ReadonlyArray<OplogTables.OpId>;
    }) {
      const inserted = yield* opRepo.insert(op);

      if (parentIds.length > 0) yield* parents.insert({ opId: inserted.id, parentIds });

      return inserted;
    });

    const append = Effect.fn("OpGraph.append")(insertWithParents, db.transaction);

    const insertAtHeads = Effect.fnUntraced(function* (op: OplogTables.NewRecordOp) {
      const parentIds = yield* opRepo.findHeads({ branchId: op.branchId });

      return yield* insertWithParents({ op, parentIds });
    });

    const edit = Effect.fn("OpGraph.edit")(function* (input: OplogTables.NewRecordOpInput) {
      const op = yield* OplogTables.NewEdit.makeEffect(input);

      return yield* insertAtHeads(op).pipe(EffectTag.expect("edit"));
    }, db.transaction);

    const upload = Effect.fn("OpGraph.upload")(function* (input: OplogTables.NewRecordOpInput) {
      const op = yield* OplogTables.NewUpload.makeEffect(input);

      return yield* insertAtHeads(op).pipe(EffectTag.expect("upload"));
    }, db.transaction);

    const diff = Effect.fn("OpGraph.diff")(function* ({
      sourceHeads,
      targetHeads,
    }: {
      readonly sourceHeads: ReadonlyArray<OplogTables.OpId>;
      readonly targetHeads: ReadonlyArray<OplogTables.OpId>;
    }) {
      const sourceOps = yield* opRepo.history({ heads: sourceHeads });
      const targetOps = new Set(yield* opRepo.history({ heads: targetHeads }));

      return Array.filter(sourceOps, (id) => !targetOps.has(id));
    });

    const visibleEdits = Effect.fn("OpGraph.visibleEdits")(function* (range: {
      readonly branchId: OplogTables.BranchId;
      readonly recordId?: Model.RecordId;
      readonly afterLocalSeq: number;
      readonly upToLocalSeq: number;
    }) {
      if (range.afterLocalSeq >= range.upToLocalSeq) return [];

      // Ordinary edits only add themselves. A fork or merge can also introduce older edits.
      const crossesBranches = yield* opRepo.hasCrossBranchParent(
        Struct.pick(range, ["branchId", "afterLocalSeq", "upToLocalSeq"]),
      );

      if (!crossesBranches) return yield* opRepo.findRecordOps(range);

      const beforeHeads = yield* opRepo.findHeads({
        branchId: range.branchId,
        upToLocalSeq: range.afterLocalSeq,
      });

      const afterHeads = yield* opRepo.findHeads({
        branchId: range.branchId,
        upToLocalSeq: range.upToLocalSeq,
      });

      if (Equal.equals(beforeHeads, afterHeads)) return [];

      // The cutoff applies to heads. A merge can reveal edits older than the checkpoint.
      const opIds = yield* diff({ sourceHeads: afterHeads, targetHeads: beforeHeads });

      return yield* opRepo.findRecordOps({ opIds, recordId: range.recordId });
    }, db.transaction);

    const merge = Effect.fn("OpGraph.merge")(function* ({
      sourceHeads,
      targetBranchId,
    }: {
      readonly sourceHeads: ReadonlyArray<OplogTables.OpId>;
      readonly targetBranchId: OplogTables.BranchId;
    }) {
      if (sourceHeads.length === 0) return Option.none();

      const targetHeads = yield* opRepo.findHeads({ branchId: targetBranchId });
      const targetOps = new Set(yield* opRepo.history({ heads: targetHeads }));

      // Each approved head brings its ancestors with it.
      const uniqueSourceHeads = new Set(sourceHeads);
      const unmergedSourceHeads = Array.filter(uniqueSourceHeads, (head) => !targetOps.has(head));

      if (unmergedSourceHeads.length === 0) return Option.none();

      const op = OplogTables.NewMerge.make({
        branchId: targetBranchId,
        createdAt: yield* DateTime.now,
      });

      yield* insertWithParents({ op, parentIds: [...targetHeads, ...unmergedSourceHeads] });

      return Option.some(op.id);
    }, db.transaction);

    return { append, edit, upload, diff, visibleEdits, merge };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide([OplogDB.Service.layer, OpRepo.Service.layer, ParentRepo.Service.layer]),
  );
}

export * as OpGraph from "./op-graph";
