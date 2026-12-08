import { Cast, Query, Type } from "effect-qb";
import { Array, Context, Effect, Equivalence, Layer, Option, Stream, type DateTime } from "effect";
import { DB } from "../db.service";
import { EffectOption } from "../effect/effect-option";
import { OplogDB } from "../oplog-db.service";
import { OplogTables } from "../oplog.tables";
import type { RecordSchema } from "../record.schema";

const INSERT_BATCH_SIZE = 180;

export type Op = OplogTables.Op;

export type InsertRow = {
  readonly id: string;
  readonly commitSeq: number | null;
  readonly branchId: string;
  readonly _tag: OplogTables.OpTag;
  readonly recordId: RecordSchema.Id | null;
  readonly payload: Uint8Array | null;
  readonly createdAt: DateTime.Utc;
};

export class Service extends Context.Service<Service>()("OplogOpRepo.Service", {
  make: Effect.gen(function* () {
    const db = yield* OplogDB.Service;

    const insert = Effect.fn("OplogOpRepo.insert")(function* (row: InsertRow) {
      return yield* db
        .find(Query.insert(OplogTables.ops, row).pipe(Query.returning(OplogTables.ops.columns)))
        .pipe(EffectOption.getOrEffect(() => new DB.NotFoundError()));
    });

    const insertIgnoreConflict = Effect.fn("OplogOpRepo.insertIgnoreConflict")(function* (
      rows: ReadonlyArray<InsertRow>,
    ) {
      const insertedIds: string[] = [];

      for (const batch of Array.chunksOf(rows, INSERT_BATCH_SIZE)) {
        const inserted = yield* db.query(
          Query.insert(OplogTables.ops).pipe(
            Query.from(DB.values(OplogTables.ops, batch)),
            Query.onConflict("id"),
            Query.returning({ id: OplogTables.ops.id }),
          ),
        );

        for (const row of inserted) insertedIds.push(row.id);
      }

      return insertedIds;
    });

    const findById = Effect.fn("OplogOpRepo.findById")(function* (opId: string) {
      return yield* db.find(
        Query.select(OplogTables.ops.columns).pipe(
          Query.from(OplogTables.ops),
          Query.where(Query.eq(OplogTables.ops.id, opId)),
        ),
      );
    });

    const findPending = Effect.fn("OplogOpRepo.findPending")(function* (limit: number) {
      return yield* db.query(
        Query.select(OplogTables.ops.columns).pipe(
          Query.from(OplogTables.ops),
          Query.where(Query.isNull(OplogTables.ops.commitSeq)),
          Query.orderBy(OplogTables.ops.localSeq),
          Query.limit(limit),
        ),
      );
    });

    const markCommitted = Effect.fn("OplogOpRepo.markCommitted")(function* (input: {
      readonly opId: string;
      readonly commitSeq: number;
    }) {
      yield* db.execute(
        Query.update(OplogTables.ops, { commitSeq: input.commitSeq }).pipe(
          Query.where(Query.eq(OplogTables.ops.id, input.opId)),
        ),
      );
    });

    const getLastCommitSeq = Effect.fn("OplogOpRepo.getLastCommitSeq")(function* () {
      return yield* db
        .find(lastCommitSelect.pipe(Query.from(OplogTables.ops)))
        .pipe(Effect.map(Option.match({ onNone: () => 0, onSome: (row) => row.commitSeq ?? 0 })));
    });

    const streamHasPending = Effect.fn("OplogOpRepo.streamHasPending")(function* () {
      const stream = yield* db.reactiveQuery(
        pendingCountSelect.pipe(
          Query.from(OplogTables.ops),
          Query.where(Query.isNull(OplogTables.ops.commitSeq)),
        ),
      );

      return stream.pipe(
        Stream.map((rows) => (rows[0]?.count ?? 0) > 0),
        Stream.changesWith(Equivalence.Boolean),
      );
    });

    return {
      findById,
      findPending,
      getLastCommitSeq,
      insert,
      insertIgnoreConflict,
      markCommitted,
      streamHasPending,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(OplogDB.Service.layer));
}

const pendingCountSelect = Query.select({
  count: Cast.to(Query.count(OplogTables.ops.localSeq), Type.int()),
});

const lastCommitSelect = Query.select({ commitSeq: Query.max(OplogTables.ops.commitSeq) });

export * as OplogOpRepo from "./op.repo";
