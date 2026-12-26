import { Cast, Query, Type } from "effect-qb";
import { Array, Context, Effect, Equivalence, identity, Layer, Option, Stream } from "effect";
import type { Filters } from "../db.filters";
import { DB } from "../db.service";
import { EffectOption } from "../effect/effect-option";
import { OplogDB } from "../oplog-db.service";
import { OplogTables } from "../oplog.tables";
import { OpFilter } from "./op.filter";

// Seven parameters per row, staying below SQLite's 999-parameter limit on older builds.
const INSERT_BATCH_SIZE = 120;

export type Insert = Omit<OplogTables.EditOp, "localSeq"> | Omit<OplogTables.MergeOp, "localSeq">;

export type FindOptions = {
  readonly filter?: Filters.Optional<OpFilter.Filter>;
  readonly limit?: number;
};

type PendingFilter = {
  readonly branchId?: OpFilter.Filter["branchId"];
  readonly tag?: OpFilter.Filter["tag"];
};

type MaxLocalSeqFilter = {
  readonly branchId?: OpFilter.Filter["branchId"];
  readonly tag?: OpFilter.Filter["tag"];
};

type MarkCommitted = {
  readonly opId: OpFilter.Filter["opId"];
  readonly branchId?: OpFilter.Filter["branchId"];
  readonly tag?: OpFilter.Filter["tag"];
  readonly commitSeq: number;
};

export class Service extends Context.Service<Service>()("OpRepo.Service", {
  make: Effect.gen(function* () {
    const db = yield* OplogDB.Service;

    const insert = Effect.fn("OplogOpRepo.insert")(function* (row: Insert) {
      return yield* db
        .find(
          Query.insert(OplogTables.op).pipe(
            Query.from(DB.values(OplogTables.op, row)),
            Query.returning(OplogTables.op.columns),
          ),
        )
        .pipe(
          EffectOption.getOrEffect(() => new DB.NotFoundError()),
          Effect.flatMap(OplogTables.decodeOp),
        );
    });

    const insertMany = Effect.fn("OplogOpRepo.insertMany")(function* (rows: ReadonlyArray<Insert>) {
      for (const batch of Array.chunksOf(rows, INSERT_BATCH_SIZE)) {
        yield* db.execute(
          Query.insert(OplogTables.op).pipe(Query.from(DB.values(OplogTables.op, batch))),
        );
      }
    }, db.transaction);

    const find = Effect.fn("OplogOpRepo.find")(function* (options: FindOptions = {}) {
      return yield* db.query(selectOpsPlan(options)).pipe(Effect.flatMap(OplogTables.decodeOps));
    });

    const findHeads = Effect.fn("OplogOpRepo.findHeads")(function* (
      branchId: OplogTables.BranchId,
    ) {
      const { op, opParent } = OplogTables;
      const onBranch = OpFilter.filter({ branchId });

      const parents = Query.select({ id: opParent.parentId }).pipe(
        Query.from(opParent),
        Query.innerJoin(op, Query.eq(opParent.opId, op.id)),
        Query.where(onBranch),
      );

      const heads = yield* db.query(
        Query.select({ id: op.id }).pipe(
          Query.from(op),
          Query.where(Query.and(onBranch, Query.not(Query.inSubquery(op.id, parents)))),
          Query.orderBy(op.id),
        ),
      );

      return Array.map(heads, (head) => head.id);
    });

    const stream = Effect.fn("OplogOpRepo.stream")(function* (options: FindOptions = {}) {
      const reactive = yield* db.reactiveQuery(selectOpsPlan(options));

      return reactive.pipe(Stream.mapEffect((rows) => OplogTables.decodeOps(rows)));
    });

    const countPending = Effect.fn("OplogOpRepo.countPending")(function* ({
      branchId,
      tag,
    }: PendingFilter = {}) {
      return yield* db
        .find(
          pendingCountSelect.pipe(
            Query.from(OplogTables.op),
            Query.where(OpFilter.filter({ branchId, tag, pending: true })),
          ),
        )
        .pipe(Effect.map(Option.match({ onNone: () => 0, onSome: (row) => row.count })));
    });

    const markCommitted = Effect.fn("OplogOpRepo.markCommitted")(function* ({
      opId,
      commitSeq,
      branchId,
      tag,
    }: MarkCommitted) {
      return yield* db
        .find(
          Query.update(OplogTables.op, { commitSeq }).pipe(
            // Keep the required ID outside whenDefined so it can never be skipped.
            Query.where(
              Query.and(Query.eq(OplogTables.op.id, opId), OpFilter.filter({ branchId, tag })),
            ),
            Query.returning(OplogTables.op.columns),
          ),
        )
        .pipe(
          EffectOption.getOrEffect(() => new DB.NotFoundError()),
          Effect.flatMap(OplogTables.decodeOp),
        );
    });

    const getLastCommitSeq = Effect.fn("OplogOpRepo.getLastCommitSeq")(function* () {
      return yield* db
        .find(lastCommitSelect.pipe(Query.from(OplogTables.op)))
        .pipe(Effect.map(Option.match({ onNone: () => 0, onSome: (row) => row.commitSeq ?? 0 })));
    });

    const getMaxLocalSeq = Effect.fn("OplogOpRepo.getMaxLocalSeq")(function* ({
      branchId,
      tag,
    }: MaxLocalSeqFilter = {}) {
      return yield* db
        .find(
          maxLocalSeqSelect.pipe(
            Query.from(OplogTables.op),
            Query.where(OpFilter.filter({ branchId, tag })),
          ),
        )
        .pipe(Effect.map(Option.match({ onNone: () => 0, onSome: (row) => row.localSeq ?? 0 })));
    });

    const streamHasPending = Effect.fn("OplogOpRepo.streamHasPending")(function* ({
      branchId,
      tag,
    }: PendingFilter = {}) {
      const reactive = yield* db.reactiveQuery(
        localSeqSelect.pipe(
          Query.from(OplogTables.op),
          Query.where(OpFilter.filter({ branchId, tag, pending: true })),
          Query.limit(1),
        ),
      );

      return reactive.pipe(
        Stream.map((rows) => rows.length > 0),
        Stream.changesWith(Equivalence.Boolean),
      );
    });

    return {
      countPending,
      find,
      findHeads,
      getLastCommitSeq,
      getMaxLocalSeq,
      insert,
      insertMany,
      markCommitted,
      stream,
      streamHasPending,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(OplogDB.Service.layer));
}

const selectOpsPlan = ({ filter = {}, limit }: FindOptions) => {
  return opSelect.pipe(
    Query.from(OplogTables.op),
    Query.where(OpFilter.filter(filter)),
    Query.orderBy(OplogTables.op.localSeq, "asc"),
    limit === undefined ? identity : Query.limit(limit),
  );
};

const opSelect: ReturnType<typeof Query.select<typeof OplogTables.op.columns>> = Query.select(
  OplogTables.op.columns,
);

const pendingCountSelect = Query.select({
  count: Cast.to(Query.count(OplogTables.op.localSeq), Type.int()),
});

const lastCommitSelect = Query.select({ commitSeq: Query.max(OplogTables.op.commitSeq) });

const maxLocalSeqSelect = Query.select({ localSeq: Query.max(OplogTables.op.localSeq) });

const localSeqSelect = Query.select({ localSeq: OplogTables.op.localSeq });

export * as OpRepo from "./op.repo";
