import { RecordSchema } from "@manotes/shared/record.schema";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { AttrsSchema } from "@manotes/shared/attrs.schema";
import { BuiltinAttrs } from "@manotes/shared/builtin-attrs";
import { DB } from "@manotes/shared/db.service";
import { Tables } from "@manotes/shared/db.tables";
import { RecordFilter } from "@manotes/shared/record/filter";
import { Effect, Exit, Layer, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { Query } from "effect-qb";
import { describe, expect, it } from "vite-plus/test";
import { NodeTestRuntime } from "./node-runtime";

type CheckpointUpdate = Pick<Tables.MaterializationCheckpoint, "lastAppliedLocalSeq" | "updatedAt">;

const database = NodeTestRuntime.dbLayer.pipe(
  Layer.provide(
    Layer.succeed(DB.Config, {
      localGraphId: "graph",
      databasePath: ":memory:",
      oplogDatabasePath: ":memory:",
    }),
  ),
  Layer.provide(NodeServices.layer),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(Reactivity.layer),
);

describe("automatic reactive query dependencies", () => {
  it("refreshes when only a nested property or backlink table changes", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        // Let the CLI hook fiber install its triggers before the first write.
        yield* Effect.yieldNow;
        const sql = yield* SqlClient.SqlClient;
        const db = yield* DB.Service;
        yield* sql`INSERT INTO records (id, content, text, createdAt, updatedAt, lastEventLocalSeq)
          VALUES ('note', '{}', 'body', '2026-10-13', '2026-10-13', 0)`;

        const stream = yield* db.reactiveQuery(
          Query.select({ id: Tables.records.id }).pipe(
            Query.from(Tables.records),
            Query.where(
              RecordFilter.filterPredicate([
                AttrsSchema.makeFilterExpr.cmp({
                  val: [
                    ["prop", BuiltinAttrs.archivedId],
                    "=",
                    AttrsSchema.PropVal.cases.bool.make({ val: false }),
                  ],
                }),
                AttrsSchema.makeFilterExpr.cmp({
                  val: [["link", "->", RecordSchema.Id.make("project")], "exists", true],
                }),
              ]),
            ),
          ),
        );

        const pull = yield* Stream.toPull(
          stream.pipe(Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b))),
        );

        expect((yield* pull)[0]).toEqual([]);

        yield* sql`INSERT INTO backlinks VALUES ('note', 'project')`;
        expect((yield* pull)[0]).toEqual([{ id: "note" }]);

        yield* sql`INSERT INTO props VALUES ('note', '[]', ${BuiltinAttrs.archivedId}, '{"_tag":"bool","val":true}')`;
        expect((yield* pull)[0]).toEqual([]);

        yield* sql`UPDATE props SET value = '{"_tag":"bool","val":false}' WHERE recordId = 'note'`;
        expect((yield* pull)[0]).toEqual([{ id: "note" }]);

        yield* sql`DELETE FROM backlinks WHERE sourceId = 'note'`;
        expect((yield* pull)[0]).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(database), Effect.timeout("5 seconds")),
    );
  });

  it("omits undefined update fields and preserves the stored values", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DB.Service;
        yield* db.execute(
          Query.insert(Tables.materializationCheckpoint, {
            id: 1,
            lastAppliedLocalSeq: 4,
            updatedAt: "before",
          }),
        );
        yield* db.execute(
          Query.insert(Tables.materializationCheckpoint, {
            id: 1,
            lastAppliedLocalSeq: 99,
            updatedAt: "ignored",
          }).pipe(Query.onConflict("id")),
        );

        const values: Partial<CheckpointUpdate> = {
          lastAppliedLocalSeq: undefined,
          updatedAt: "after",
        };

        yield* db.execute(
          Query.update(Tables.materializationCheckpoint, values).pipe(
            Query.where(Query.eq(Tables.materializationCheckpoint.id, 1)),
          ),
        );

        expect(
          yield* db.query(
            Query.select(Tables.materializationCheckpoint.columns).pipe(
              Query.from(Tables.materializationCheckpoint),
            ),
          ),
        ).toEqual([{ id: 1, lastAppliedLocalSeq: 4, updatedAt: "after" }]);

        const empty: Partial<CheckpointUpdate> = { updatedAt: undefined };
        expect(
          Exit.isFailure(
            yield* Effect.exit(db.execute(Query.update(Tables.materializationCheckpoint, empty))),
          ),
        ).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(database)),
    );
  });
});
