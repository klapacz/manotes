import { Array, DateTime, Effect, Option, Struct } from "effect";
import { nanoid } from "nanoid";
import { OplogDB } from "./oplog-db.service";
import { OplogTables } from "./oplog.tables";
import { OpRepo } from "./oplog/op.repo";
import { ParentRepo } from "./oplog/parent.repo";

export const append = Effect.fn("Oplog.append")(function* ({
  op,
  parentIds,
}: {
  readonly op: OpRepo.Insert;
  readonly parentIds: ReadonlyArray<OplogTables.OpId>;
}) {
  const db = yield* OplogDB.Service;
  const ops = yield* OpRepo.Service;
  const parents = yield* ParentRepo.Service;

  return yield* db.transaction(
    Effect.gen(function* () {
      const inserted = yield* ops.insert(op);
      yield* parents.insert({ opId: inserted.id, parentIds });

      return inserted;
    }),
  );
});

export const diff = Effect.fn("Oplog.diff")(function* ({
  sourceHeads,
  targetHeads,
}: {
  readonly sourceHeads: ReadonlyArray<OplogTables.OpId>;
  readonly targetHeads: ReadonlyArray<OplogTables.OpId>;
}) {
  const ops = yield* OpRepo.Service;
  const sourceOps = yield* ops.history({ heads: sourceHeads });
  const targetOps = new Set(yield* ops.history({ heads: targetHeads }));

  return Array.filter(sourceOps, (id) => !targetOps.has(id));
});

export const merge = Effect.fn("Oplog.merge")(function* ({
  sourceHeads,
  targetBranchId,
}: {
  readonly sourceHeads: ReadonlyArray<OplogTables.OpId>;
  readonly targetBranchId: OplogTables.BranchId;
}) {
  if (sourceHeads.length === 0) return Option.none();

  const db = yield* OplogDB.Service;
  const ops = yield* OpRepo.Service;

  return yield* db.transaction(
    Effect.gen(function* () {
      const targetHeads = yield* ops.findHeads(targetBranchId);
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

      yield* append({ op, parentIds: [...targetHeads, ...unmergedSourceHeads] });

      return Option.some(op.id);
    }),
  );
});

const Merge = OplogTables.Op.cases.merge.mapFields(Struct.omit(["localSeq"]));

export * as Oplog from "./oplog";
