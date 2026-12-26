import {
  Array,
  Context,
  DateTime,
  Effect,
  Equal,
  Filter,
  Layer,
  Option,
  Schema,
  Struct,
} from "effect";
import { nanoid } from "nanoid";
import { EffectTag } from "./effect/tag";
import { OplogDB } from "./oplog-db.service";
import { OplogTables } from "./oplog.tables";
import { OpRepo } from "./oplog/op.repo";
import { ParentRepo } from "./oplog/parent.repo";
import { RecordSchema } from "./record.schema";

export const mainBranchId = OplogTables.BranchId.make("main");

export type EditInput = {
  readonly branchId: OplogTables.BranchId;
  readonly recordId: RecordSchema.Id;
  readonly payload: Uint8Array;
  readonly createdAt: DateTime.Utc;
  readonly id?: OplogTables.OpId;
};

export const makeEdit = Effect.fn("Oplog.makeEdit")(function* (input: EditInput) {
  return Edit.make({
    id: input.id ?? OplogTables.OpId.make(nanoid()),
    branchId: input.branchId,
    recordId: yield* Schema.decodeEffect(RecordSchema.CreateId)(input.recordId),
    payload: input.payload,
    createdAt: input.createdAt,
    commitSeq: null,
  });
});

export class Service extends Context.Service<Service>()("Oplog.Service", {
  make: Effect.gen(function* () {
    const db = yield* OplogDB.Service;
    const ops = yield* OpRepo.Service;
    const parents = yield* ParentRepo.Service;

    const insertWithParents = Effect.fnUntraced(function* ({
      op,
      parentIds,
    }: {
      readonly op: OpRepo.Insert;
      readonly parentIds: ReadonlyArray<OplogTables.OpId>;
    }) {
      const inserted = yield* ops.insert(op);

      if (parentIds.length > 0) yield* parents.insert({ opId: inserted.id, parentIds });

      return inserted;
    });

    const append = Effect.fn("Oplog.append")(insertWithParents, db.transaction);

    const edit = Effect.fn("Oplog.edit")(function* (input: EditInput) {
      const op = yield* makeEdit(input);
      const parentIds = yield* ops.findHeads({ branchId: input.branchId });

      return yield* insertWithParents({ op, parentIds }).pipe(EffectTag.expect("edit"));
    }, db.transaction);

    const diff = Effect.fn("Oplog.diff")(function* ({
      sourceHeads,
      targetHeads,
    }: {
      readonly sourceHeads: ReadonlyArray<OplogTables.OpId>;
      readonly targetHeads: ReadonlyArray<OplogTables.OpId>;
    }) {
      const sourceOps = yield* ops.history({ heads: sourceHeads });
      const targetOps = new Set(yield* ops.history({ heads: targetHeads }));

      return Array.filter(sourceOps, (id) => !targetOps.has(id));
    });

    const visibleEdits = Effect.fn("Oplog.visibleEdits")(function* (range: {
      readonly branchId: OplogTables.BranchId;
      readonly recordId?: RecordSchema.Id;
      readonly afterLocalSeq: number;
      readonly upToLocalSeq: number;
    }) {
      if (range.afterLocalSeq >= range.upToLocalSeq) return [];

      // Ordinary edits only add themselves. A fork or merge can also introduce older edits.
      const crossesBranches = yield* ops.hasCrossBranchParent(
        Struct.pick(range, ["branchId", "afterLocalSeq", "upToLocalSeq"]),
      );

      if (!crossesBranches) {
        const edits = yield* ops.find({ filter: { ...range, tag: "edit" } });

        return Array.filterMap(edits, Filter.tagged("edit"));
      }

      const beforeHeads = yield* ops.findHeads({
        branchId: range.branchId,
        upToLocalSeq: range.afterLocalSeq,
      });

      const afterHeads = yield* ops.findHeads({
        branchId: range.branchId,
        upToLocalSeq: range.upToLocalSeq,
      });

      if (Equal.equals(beforeHeads, afterHeads)) return [];

      // The cutoff applies to heads. A merge can reveal edits older than the checkpoint.
      const opIds = yield* diff({ sourceHeads: afterHeads, targetHeads: beforeHeads });
      const newOps = yield* ops.find({ filter: { opIds, recordId: range.recordId } });

      return Array.filterMap(newOps, Filter.tagged("edit"));
    }, db.transaction);

    const merge = Effect.fn("Oplog.merge")(function* ({
      sourceHeads,
      targetBranchId,
    }: {
      readonly sourceHeads: ReadonlyArray<OplogTables.OpId>;
      readonly targetBranchId: OplogTables.BranchId;
    }) {
      if (sourceHeads.length === 0) return Option.none();

      const targetHeads = yield* ops.findHeads({ branchId: targetBranchId });
      const targetOps = new Set(yield* ops.history({ heads: targetHeads }));

      // Each approved head brings its ancestors with it.
      const uniqueSourceHeads = new Set(sourceHeads);
      const unmergedSourceHeads = Array.filter(uniqueSourceHeads, (head) => !targetOps.has(head));

      if (unmergedSourceHeads.length === 0) return Option.none();

      const op = Merge.make({
        id: OplogTables.OpId.make(nanoid()),
        branchId: targetBranchId,
        createdAt: yield* DateTime.now,
        commitSeq: null,
        recordId: null,
        payload: null,
      });

      yield* insertWithParents({ op, parentIds: [...targetHeads, ...unmergedSourceHeads] });

      return Option.some(op.id);
    }, db.transaction);

    return { append, edit, diff, visibleEdits, merge };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide([OplogDB.Service.layer, OpRepo.Service.layer, ParentRepo.Service.layer]),
  );
}

const Edit = OplogTables.Op.cases.edit.mapFields(Struct.omit(["localSeq"]));

const Merge = OplogTables.Op.cases.merge.mapFields(Struct.omit(["localSeq"]));

export * as Oplog from "./oplog";
