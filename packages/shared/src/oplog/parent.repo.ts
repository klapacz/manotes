import { Array, Context, Data, Effect, Layer } from "effect";
import { Query, Table } from "effect-qb";
import { DB } from "../db.service";
import { OplogDB } from "../oplog-db.service";
import { OplogTables } from "../oplog.tables";

// One parameter for the child, the rest for parents on SQLite builds limited to 999.
const PARENT_BATCH_SIZE = 998;

export class InvalidParentsError extends Data.TaggedError("InvalidParentsError")<{
  readonly opId: OplogTables.OpId;
}> {}

export class Service extends Context.Service<Service>()("ParentRepo.Service", {
  make: Effect.gen(function* () {
    const db = yield* OplogDB.Service;
    const { op, opParent } = OplogTables;

    const insert = Effect.fn("OplogParentRepo.insert")(function* ({
      opId,
      parentIds,
    }: {
      readonly opId: OplogTables.OpId;
      readonly parentIds: ReadonlyArray<OplogTables.OpId>;
    }) {
      for (const ids of Array.chunksOf(parentIds, PARENT_BATCH_SIZE)) {
        // Parents must already have been stored when the child arrived.
        const edges = Query.select({ opId: op.id, parentId: parent.id }).pipe(
          Query.from(op),
          Query.innerJoin(parent, Query.lt(parent.localSeq, op.localSeq)),
          Query.where(Query.and(Query.eq(op.id, opId), Query.in(parent.id, ...ids))),
        );

        const inserted = yield* db.query(
          Query.insert(opParent).pipe(
            Query.from(edges),
            Query.returning({ parentId: opParent.parentId }),
          ),
        );

        if (inserted.length !== ids.length) return yield* new InvalidParentsError({ opId });
      }
    }, db.transaction);

    // Backup files already validate parent order before the graph is created.
    const insertMany = Effect.fn("OplogParentRepo.insertMany")(function* (
      edges: ReadonlyArray<OplogTables.OpParent>,
    ) {
      for (const batch of Array.chunksOf(edges, PARENT_BATCH_SIZE / 2)) {
        yield* db.execute(Query.insert(opParent).pipe(Query.from(DB.values(opParent, batch))));
      }
    }, db.transaction);

    const findMany = Effect.fn("OplogParentRepo.findMany")(function* (
      opIds: ReadonlyArray<OplogTables.OpId>,
    ) {
      const byOp = new Map<OplogTables.OpId, OplogTables.OpId[]>();

      for (const ids of Array.chunksOf(new Set(opIds), PARENT_BATCH_SIZE)) {
        const rows = yield* db.query(
          Query.select(opParent.columns).pipe(
            Query.from(opParent),
            Query.where(Query.in(opParent.opId, ...ids)),
            Query.orderBy(opParent.parentId),
          ),
        );

        for (const { opId, parentId } of rows) {
          const parents = byOp.get(opId);

          if (parents) parents.push(parentId);
          else byOp.set(opId, [parentId]);
        }
      }

      return byOp;
    });

    const find = Effect.fn("OplogParentRepo.find")(function* (opId: OplogTables.OpId) {
      const parents = yield* findMany([opId]);

      return parents.get(opId) ?? [];
    });

    return { insert, insertMany, find, findMany };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(OplogDB.Service.layer));
}

const parent = Table.alias(OplogTables.op, "parent");

export * as ParentRepo from "./parent.repo";
