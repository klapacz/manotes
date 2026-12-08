import { Column, Query, Table } from "effect-qb";
import { Array, Context, Effect, Layer, Schema } from "effect";
import { OplogDB } from "../oplog-db.service";
import { OplogTables } from "../oplog.tables";

const SQL_IN_CHUNK_SIZE = 500;

export class Service extends Context.Service<Service>()("OplogDagRepo.Service", {
  make: Effect.gen(function* () {
    const db = yield* OplogDB.Service;

    /**
     * Walk 1: recursively walks backwards from `sourceBranchId`'s live heads
     * through `op_parents`, stopping at `targetBranchId`. Returns candidate ops
     * ordered by `localSeq ASC`.
     */
    const findCandidateOps = Effect.fn("OplogDagRepo.findCandidateOps")(function* (input: {
      readonly sourceBranchId: string;
      readonly targetBranchId: string;
    }) {
      const candidatesBase = Query.select({ opId: OplogTables.ops.id }).pipe(
        Query.from(OplogTables.ops),
        Query.innerJoin(
          OplogTables.branchHeads,
          Query.eq(OplogTables.branchHeads.opId, OplogTables.ops.id),
        ),
        Query.where(
          Query.and(
            Query.eq(OplogTables.branchHeads.branchId, input.sourceBranchId),
            Query.eq(OplogTables.branchHeads.abandoned, 0),
            Query.neq(OplogTables.ops.branchId, input.targetBranchId),
            Query.neq(OplogTables.ops._tag, "abandon"),
          ),
        ),
      );

      const candidatesStep = Query.select({ opId: OplogTables.ops.id }).pipe(
        Query.from(OplogTables.ops),
        Query.innerJoin(
          OplogTables.opParents,
          Query.eq(OplogTables.opParents.parentId, OplogTables.ops.id),
        ),
        Query.innerJoin(
          candidatesCteRef,
          Query.eq(candidatesCteRef.opId, OplogTables.opParents.opId),
        ),
        Query.where(
          Query.and(
            Query.neq(OplogTables.ops.branchId, input.targetBranchId),
            Query.neq(OplogTables.ops._tag, "abandon"),
          ),
        ),
      );

      const candidates = Query.withRecursive(
        Query.union(candidatesBase, candidatesStep),
        "candidates",
      );

      return yield* db.query(
        Query.select(OplogTables.ops.columns).pipe(
          Query.from(OplogTables.ops),
          Query.innerJoin(candidates, Query.eq(OplogTables.ops.id, candidates.opId)),
          Query.orderBy(OplogTables.ops.localSeq),
        ),
      );
    });

    /**
     * Walk 2: recursively walks forwards from `startOpIds` along
     * `op_parents_parent_idx`, stopping at `targetBranchId`. Returns the set
     * of starting op IDs that reach a non-abandon op on `targetBranchId`.
     */
    const findMergedOpIds = Effect.fn("OplogDagRepo.findMergedOpIds")(function* (input: {
      readonly startOpIds: ReadonlyArray<string>;
      readonly targetBranchId: string;
    }) {
      const dedupedStart = Array.dedupe(input.startOpIds);

      if (dedupedStart.length === 0) return new Set<string>();

      const chunks = yield* Effect.forEach(
        Array.chunksOf(dedupedStart, SQL_IN_CHUNK_SIZE),
        (chunk) => {
          const forwardBase = Query.select({
            originId: OplogTables.ops.id,
            opId: childOps.id,
          }).pipe(
            Query.from(OplogTables.ops),
            Query.innerJoin(childOps, Query.eq(childOps.id, OplogTables.ops.id)),
            Query.where(
              Query.and(
                Query.in(OplogTables.ops.id, ...chunk),
                Query.neq(OplogTables.ops.branchId, input.targetBranchId),
                Query.neq(OplogTables.ops._tag, "abandon"),
              ),
            ),
          );

          const forwardStep = Query.select({
            originId: OplogTables.ops.id,
            opId: childOps.id,
          }).pipe(
            Query.from(OplogTables.ops),
            Query.innerJoin(forwardCteRef, Query.eq(forwardCteRef.originId, OplogTables.ops.id)),
            Query.innerJoin(
              OplogTables.opParents,
              Query.eq(OplogTables.opParents.parentId, forwardCteRef.opId),
            ),
            Query.innerJoin(childOps, Query.eq(childOps.id, OplogTables.opParents.opId)),
            Query.where(
              Query.and(
                Query.neq(childOps.branchId, input.targetBranchId),
                Query.neq(childOps._tag, "abandon"),
              ),
            ),
          );

          const forward = Query.withRecursive(Query.union(forwardBase, forwardStep), "forward");

          return db.query(
            Query.select({ opId: forward.originId }).pipe(
              Query.distinct(),
              Query.from(forward),
              Query.innerJoin(
                OplogTables.opParents,
                Query.eq(OplogTables.opParents.parentId, forward.opId),
              ),
              Query.innerJoin(
                OplogTables.ops,
                Query.eq(OplogTables.ops.id, OplogTables.opParents.opId),
              ),
              Query.where(
                Query.and(
                  Query.eq(OplogTables.ops.branchId, input.targetBranchId),
                  Query.neq(OplogTables.ops._tag, "abandon"),
                ),
              ),
            ),
          );
        },
      );

      return new Set(Array.map(Array.flatten(chunks), (row) => row.opId));
    });

    return {
      findCandidateOps,
      findMergedOpIds,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(OplogDB.Service.layer));
}

const childOps = Table.alias(OplogTables.ops, "child_ops");

const candidatesCteRef = Table.make("candidates", {
  opId: Column.text().pipe(Column.schema(Schema.NonEmptyString)),
});

const forwardCteRef = Table.make("forward", {
  originId: Column.text().pipe(Column.schema(Schema.NonEmptyString)),
  opId: Column.text().pipe(Column.schema(Schema.NonEmptyString)),
});

export * as OplogDagRepo from "./dag.repo";
