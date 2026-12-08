import { Query } from "effect-qb";
import { Array, Context, Effect, Layer, Option } from "effect";
import { DB } from "../db.service";
import { OplogDB } from "../oplog-db.service";
import { OplogTables } from "../oplog.tables";

const SQL_IN_CHUNK_SIZE = 500;

export type Edge = {
  readonly opId: string;
  readonly parentId: string;
};

export class Service extends Context.Service<Service>()("OplogOpParentRepo.Service", {
  make: Effect.gen(function* () {
    const db = yield* OplogDB.Service;

    const insert = Effect.fn("OplogOpParentRepo.insert")(function* (edges: ReadonlyArray<Edge>) {
      for (const batch of Array.chunksOf(edges, SQL_IN_CHUNK_SIZE)) {
        yield* db.execute(
          Query.insert(OplogTables.opParents).pipe(
            Query.from(DB.values(OplogTables.opParents, batch)),
          ),
        );
      }
    });

    const hasSameBranchChild = Effect.fn("OplogOpParentRepo.hasSameBranchChild")(function* (input: {
      readonly branchId: string;
      readonly opId: string;
    }) {
      return yield* db
        .find(
          Query.select({ opId: OplogTables.opParents.opId }).pipe(
            Query.from(OplogTables.opParents),
            Query.innerJoin(
              OplogTables.ops,
              Query.eq(OplogTables.ops.id, OplogTables.opParents.opId),
            ),
            Query.where(
              Query.and(
                Query.eq(OplogTables.opParents.parentId, input.opId),
                Query.eq(OplogTables.ops.branchId, input.branchId),
              ),
            ),
            Query.limit(1),
          ),
        )
        .pipe(Effect.map(Option.isSome));
    });

    const findByOpId = Effect.fn("OplogOpParentRepo.findByOpId")(function* (opId: string) {
      const rows = yield* db.query(
        Query.select({ parentId: OplogTables.opParents.parentId }).pipe(
          Query.from(OplogTables.opParents),
          Query.where(Query.eq(OplogTables.opParents.opId, opId)),
          Query.orderBy(OplogTables.opParents.parentId),
        ),
      );

      return Array.map(rows, (row) => row.parentId);
    });

    const findByOpIds = Effect.fn("OplogOpParentRepo.findByOpIds")(function* (
      opIds: ReadonlyArray<string>,
    ) {
      if (opIds.length === 0) return Array.empty<OplogTables.OpParent>();

      const chunks = yield* Effect.forEach(Array.chunksOf(opIds, SQL_IN_CHUNK_SIZE), (chunk) => {
        return db.query(
          Query.select(OplogTables.opParents.columns).pipe(
            Query.from(OplogTables.opParents),
            Query.where(Query.in(OplogTables.opParents.opId, ...chunk)),
            Query.orderBy(OplogTables.opParents.parentId),
          ),
        );
      });

      return Array.flatten(chunks);
    });

    return {
      findByOpId,
      findByOpIds,
      hasSameBranchChild,
      insert,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(OplogDB.Service.layer));
}

export * as OplogOpParentRepo from "./op-parent.repo";
