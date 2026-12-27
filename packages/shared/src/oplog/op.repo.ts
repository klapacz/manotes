import { Cast, type Column, ExpressionAst, Query, Table, Type } from "effect-qb";
import {
  Array,
  Context,
  Effect,
  Equal,
  Equivalence,
  identity,
  Layer,
  Option,
  Schema,
  Stream,
} from "effect";
import { SqlSchema, Statement } from "effect/sql";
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
    const sql = yield* OplogDB.SqlClient;
    const { op, opParent } = OplogTables;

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

    const findHeads = Effect.fn("OplogOpRepo.findHeads")(function* (filter: {
      readonly branchId: OpFilter.Filter["branchId"];
      readonly upToLocalSeq?: OpFilter.Filter["upToLocalSeq"];
    }) {
      // Only a child already present at the cutoff can displace a head.
      const onBranch = OpFilter.filter(filter);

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

    // UNION visits a shared ancestor only once, even across nested merges.
    const historyRows = SqlSchema.findAll({
      Request: Schema.fromJsonString(Schema.Array(OplogTables.OpId)),
      Result: Schema.Struct({ id: Schema.NullOr(OplogTables.OpId) }),
      execute: (heads) => {
        return sql`
          WITH RECURSIVE history(id) AS (
            SELECT value FROM json_each(${heads})
            UNION
            SELECT ${column(opParent.parentId)}
            FROM history JOIN ${sql(opParent.name)} ON ${column(opParent.opId)} = history.id
          )
          SELECT ${column(op.id)} AS id
          FROM history LEFT JOIN ${sql(op.name)} ON ${column(op.id)} = history.id
          ORDER BY ${column(op.localSeq)}
        `;
      },
    });

    const history = Effect.fn("OplogOpRepo.history")(function* ({
      heads,
    }: {
      readonly heads: ReadonlyArray<OplogTables.OpId>;
    }) {
      const ids: OplogTables.OpId[] = [];

      for (const { id } of yield* historyRows(heads)) {
        if (id === null) return yield* new DB.NotFoundError();
        ids.push(id);
      }

      return ids;
    });

    const stream = Effect.fn("OplogOpRepo.stream")(function* (options: FindOptions = {}) {
      const reactive = yield* db.reactiveQuery(selectOpsPlan(options));

      return reactive.pipe(Stream.mapEffect((rows) => OplogTables.decodeOps(rows)));
    });

    const streamBranchActivity = Effect.fn("OplogOpRepo.streamBranchActivity")(function* (input: {
      readonly targetBranchId: OplogTables.BranchId;
    }) {
      // Only a merge can bring other branches into the target. Ignore ordinary target edits.
      const activity = yield* db.reactiveQuery(
        Query.select({ branchId: op.branchId, localSeq: Query.max(op.localSeq) }).pipe(
          Query.from(op),
          Query.where(
            Query.or(Query.neq(op.branchId, input.targetBranchId), Query.eq(op._tag, "merge")),
          ),
          Query.groupBy(op.branchId),
          Query.orderBy(Query.max(op.localSeq), "desc"),
        ),
      );

      return activity.pipe(Stream.changesWith((previous, next) => Equal.equals(previous, next)));
    });

    const streamBatchMaxLocalSeq = Effect.fn("OplogOpRepo.streamBatchMaxLocalSeq")(
      function* (input: {
        readonly branchId: OplogTables.BranchId;
        readonly afterLocalSeq: number;
        readonly limit: number;
      }) {
        // Count operations, including merges, without loading their payloads.
        const localSeqRows = yield* db.reactiveQuery(
          localSeqSelect.pipe(
            Query.from(op),
            Query.where(
              OpFilter.filter({ branchId: input.branchId, afterLocalSeq: input.afterLocalSeq }),
            ),
            Query.orderBy(op.localSeq, "asc"),
            Query.limit(input.limit),
          ),
        );

        return localSeqRows.pipe(
          Stream.map((rows) => rows.at(-1)?.localSeq ?? input.afterLocalSeq),
          Stream.changes,
        );
      },
    );

    const hasCrossBranchParent = Effect.fn("OplogOpRepo.hasCrossBranchParent")(function* (range: {
      readonly branchId: OplogTables.BranchId;
      readonly afterLocalSeq: number;
      readonly upToLocalSeq: number;
    }) {
      const parent = Table.alias(op, "parent");

      const edge = yield* db.find(
        Query.select({ id: op.id }).pipe(
          Query.from(op),
          Query.innerJoin(opParent, Query.eq(opParent.opId, op.id)),
          Query.innerJoin(parent, Query.eq(opParent.parentId, parent.id)),
          Query.where(Query.and(OpFilter.filter(range), Query.neq(parent.branchId, op.branchId))),
          Query.limit(1),
        ),
      );

      return Option.isSome(edge);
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

    const getMaxLocalSeq = Effect.fn("OplogOpRepo.getMaxLocalSeq")(function* (
      filter: MaxLocalSeqFilter = {},
    ) {
      const row = yield* db.find(selectMaxLocalSeqPlan(filter));

      return Option.match(row, { onNone: () => 0, onSome: (row) => row.localSeq ?? 0 });
    });

    const streamMaxLocalSeq = Effect.fn("OplogOpRepo.streamMaxLocalSeq")(function* (
      filter: MaxLocalSeqFilter = {},
    ) {
      const rows = yield* db.reactiveQuery(selectMaxLocalSeqPlan(filter));

      return rows.pipe(
        Stream.map((rows) => rows[0]?.localSeq ?? 0),
        Stream.changes,
      );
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
      hasCrossBranchParent,
      history,
      insert,
      insertMany,
      markCommitted,
      stream,
      streamBranchActivity,
      streamBatchMaxLocalSeq,
      streamHasPending,
      streamMaxLocalSeq,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(OplogDB.Service.layer));
}

function column(field: Column.AnyBound) {
  const { tableName, columnName } = field[ExpressionAst.TypeId];

  return Statement.identifier(`${tableName}.${columnName}`);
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

const selectMaxLocalSeqPlan = (filter: MaxLocalSeqFilter) => {
  return Query.select({ localSeq: Query.max(OplogTables.op.localSeq) }).pipe(
    Query.from(OplogTables.op),
    Query.where(OpFilter.filter(filter)),
  );
};

const localSeqSelect = Query.select({ localSeq: OplogTables.op.localSeq });

export * as OpRepo from "./op.repo";
