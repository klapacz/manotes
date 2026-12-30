import * as Model from "@manotes/model";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { BuiltinAttrs } from "@manotes/shared/builtin-attrs";
import { DB } from "@manotes/shared/db.service";
import { EffectDB } from "@manotes/shared/effect-db";
import { Tables } from "@manotes/shared/db.tables";
import { RecordRepo } from "@manotes/shared/record.repo";
import { RecordFilter } from "@manotes/shared/record/filter";
import { Effect, Exit, Layer, Option, Schema, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { Query } from "effect-qb";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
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
  it("traces one-shot reads and the full stream pipeline separately", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DB.Service;

        const read = db.read("Test.read")(() => {
          return Query.select({ id: Tables.records.id }).pipe(
            Query.from(Tables.records),
            EffectDB.query,
            EffectDB.flatMap(() => Effect.currentSpan),
            EffectDB.stream(
              Stream.mapEffect(
                Effect.fnUntraced(function* (querySpan) {
                  const streamSpan = yield* Effect.currentSpan;

                  return [querySpan.name, streamSpan.name];
                }),
              ),
            ),
          );
        });

        const result = read();
        expect((yield* result.exec).name).toBe("Test.read.exec");
        expect(yield* Stream.runHead(result.stream)).toEqual(
          Option.some(["Test.read.stream", "Test.read.stream"]),
        );
      }).pipe(Effect.provide(database)),
    );
  });

  it("shares decoding and arguments while allowing a different stream result", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.yieldNow;
        const db = yield* DB.Service;
        const sql = yield* SqlClient.SqlClient;

        const readCount = db.read("readCount")((fallback: number) => {
          return Query.select({ text: Tables.records.text }).pipe(
            Query.from(Tables.records),
            EffectDB.find,
            EffectDB.map(
              Option.match({ onNone: () => String(fallback), onSome: (row) => row.text }),
            ),
            EffectDB.flatMap(Schema.decodeEffect(Schema.FiniteFromString)),
            EffectDB.stream(Stream.map((count) => count > fallback)),
          );
        });

        const count = readCount(2);
        expectTypeOf<Effect.Success<typeof count.exec>>().toEqualTypeOf<number>();
        expectTypeOf<Stream.Success<typeof count.stream>>().toEqualTypeOf<boolean>();

        const pull = yield* Stream.toPull(count.stream);
        expect(yield* count.exec).toBe(2);
        expect((yield* pull)[0]).toBe(false);

        yield* sql`INSERT INTO records (id, content, text, createdAt, updatedAt, lastAppliedLocalSeq)
          VALUES ('note', '{}', '3', '2026-10-13', '2026-10-13', 0)`;
        expect(yield* count.exec).toBe(3);
        expect((yield* pull)[0]).toBe(true);

        yield* sql`UPDATE records SET text = 'invalid' WHERE id = 'note'`;
        expect(yield* Effect.flip(count.exec)).toBeInstanceOf(Schema.SchemaError);
        expect(yield* Effect.flip(pull)).toBeInstanceOf(Schema.SchemaError);
      }).pipe(Effect.scoped, Effect.provide(database), Effect.timeout("5 seconds")),
    );
  });

  it("refreshes when only a nested property or backlink table changes", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        // Let the CLI hook fiber install its triggers before the first write.
        yield* Effect.yieldNow;
        const sql = yield* SqlClient.SqlClient;
        const db = yield* DB.Service;
        yield* sql`INSERT INTO records (id, content, text, createdAt, updatedAt, lastAppliedLocalSeq)
          VALUES ('note', '{}', 'body', '2026-10-13', '2026-10-13', 0)`;

        const stream = yield* db.reactiveQuery(
          Query.select({ id: Tables.records.id }).pipe(
            Query.from(Tables.records),
            Query.where(
              RecordFilter.filterPredicate([
                Model.makeFilterExpr.cmp({
                  val: [
                    ["prop", BuiltinAttrs.archivedId],
                    "=",
                    Model.PropValue.cases.bool.make({ val: false }),
                  ],
                }),
                Model.makeFilterExpr.cmp({
                  val: [["link", "->", Model.RecordId.make("project")], "exists", true],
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

  it("shows backlinks only while at least one incoming record is unarchived", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.yieldNow;
        const sql = yield* SqlClient.SqlClient;
        const records = yield* RecordRepo.Service;
        const target = Model.RecordId.make("project");

        yield* sql`INSERT INTO records (id, content, text, createdAt, updatedAt, lastAppliedLocalSeq)
          VALUES ('note', '{}', 'body', '2026-10-13', '2026-10-13', 0),
                 ('project', '{}', 'title', '2026-10-13', '2026-10-13', 0)`;
        yield* sql`INSERT INTO backlinks VALUES ('project', 'note')`;

        const preview = records.findPreview([
          Model.makeFilterExpr.cmp({ val: ["id", "=", target] }),
        ]);

        const pull = yield* Stream.toPull(
          preview.stream.pipe(Stream.map(Option.map((record) => record.hasBacklinks))),
        );

        expect((yield* pull)[0]).toEqual(Option.some(false));

        yield* sql`INSERT INTO backlinks VALUES ('note', 'project')`;
        expect((yield* pull)[0]).toEqual(Option.some(true));

        const boot = yield* records.findBootById(Model.RecordId.make("note"));
        expect(Option.map(boot, (result) => result.backlinks)).toEqual(
          Option.some([expect.objectContaining({ id: target, hasBacklinks: true })]),
        );

        yield* sql`INSERT INTO props VALUES ('note', '[]', ${BuiltinAttrs.archivedId}, '{"_tag":"bool","val":true}')`;
        expect((yield* pull)[0]).toEqual(Option.some(false));

        yield* sql`DELETE FROM props WHERE recordId = 'note'`;
        expect((yield* pull)[0]).toEqual(Option.some(true));

        yield* sql`DELETE FROM backlinks WHERE sourceId = 'note'`;
        expect((yield* pull)[0]).toEqual(Option.some(false));
      }).pipe(
        Effect.scoped,
        Effect.provide(RecordRepo.Service.layer),
        Effect.provide(database),
        Effect.timeout("5 seconds"),
      ),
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
