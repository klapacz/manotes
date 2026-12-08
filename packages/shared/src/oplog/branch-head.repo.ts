import { Query } from "effect-qb";
import { Array, Context, Effect, Layer } from "effect";
import { OplogDB } from "../oplog-db.service";
import { OplogTables } from "../oplog.tables";

const SQL_IN_CHUNK_SIZE = 500;

export type InsertRow = {
  readonly branchId: string;
  readonly opId: string;
  readonly abandoned: boolean;
};

export class Service extends Context.Service<Service>()("OplogBranchHeadRepo.Service", {
  make: Effect.gen(function* () {
    const db = yield* OplogDB.Service;

    const insert = Effect.fn("OplogBranchHeadRepo.insert")(function* (row: InsertRow) {
      yield* db.execute(Query.insert(OplogTables.branchHeads, row));
    });

    const remove = Effect.fn("OplogBranchHeadRepo.remove")(function* (
      branchId: string,
      opIds: ReadonlyArray<string>,
    ) {
      for (const chunk of Array.chunksOf(opIds, SQL_IN_CHUNK_SIZE)) {
        yield* db.execute(
          Query.delete(OplogTables.branchHeads).pipe(
            Query.where(
              Query.and(
                Query.eq(OplogTables.branchHeads.branchId, branchId),
                Query.in(OplogTables.branchHeads.opId, ...chunk),
              ),
            ),
          ),
        );
      }
    });

    const findLive = Effect.fn("OplogBranchHeadRepo.findLive")(function* (branchId: string) {
      const rows = yield* db.query(
        Query.select({ opId: OplogTables.branchHeads.opId }).pipe(
          Query.from(OplogTables.branchHeads),
          Query.where(
            Query.and(
              Query.eq(OplogTables.branchHeads.branchId, branchId),
              Query.eq(OplogTables.branchHeads.abandoned, 0),
            ),
          ),
          Query.orderBy(OplogTables.branchHeads.opId),
        ),
      );

      return Array.map(rows, (row) => row.opId);
    });

    const findLiveExcludingBranch = Effect.fn("OplogBranchHeadRepo.findLiveExcludingBranch")(
      function* (excludedBranchId: string) {
        return yield* db.query(
          Query.select({
            branchId: OplogTables.branchHeads.branchId,
            opId: OplogTables.branchHeads.opId,
          }).pipe(
            Query.from(OplogTables.branchHeads),
            Query.where(
              Query.and(
                Query.eq(OplogTables.branchHeads.abandoned, 0),
                Query.neq(OplogTables.branchHeads.branchId, excludedBranchId),
              ),
            ),
            Query.orderBy(OplogTables.branchHeads.branchId),
          ),
        );
      },
    );

    return {
      findLive,
      findLiveExcludingBranch,
      insert,
      remove,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(OplogDB.Service.layer));
}

export * as OplogBranchHeadRepo from "./branch-head.repo";
