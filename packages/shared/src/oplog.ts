import { Array, Effect } from "effect";
import { OplogDB } from "./oplog-db.service";
import type { OplogTables } from "./oplog.tables";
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
  const source = yield* ops.history({ heads: sourceHeads });
  const target = new Set(yield* ops.history({ heads: targetHeads }));

  return Array.filter(source, (id) => !target.has(id));
});

export * as Oplog from "./oplog";
