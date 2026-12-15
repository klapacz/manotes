import { DatabaseSync } from "node:sqlite";
import { DateTime, Effect, Exit, Schema } from "effect";
import { Query } from "effect-qb";
import * as Sqlite from "effect-qb/sqlite";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { Tables } from "../src/db.tables";
import { Filters } from "../src/db.filters";
import { OpFilter } from "../src/oplog/op.filter";
import { OplogTables } from "../src/oplog.tables";
import { DB } from "../src/db.service";
import { RecordSchema } from "../src/record.schema";
import { AttrsSchema } from "../src/attrs.schema";
import { SqliteJson } from "@manotes/effect-qb-sqlite/json";
import type { UnknownNodeJSON } from "../src/node-json";

describe("application column codecs", () => {
  it("keeps the explicit branch and tag while SQLite assigns localSeq", async () => {
    await withDatabase(async (database, executor) => {
      const input = editInput();

      const [op] = await Effect.runPromise(
        executor.execute(
          Query.insert(OplogTables.op).pipe(
            Query.from(DB.values(OplogTables.op, { ...input, commitSeq: undefined })),
            Query.returning(OplogTables.op.columns),
          ),
        ),
      );

      expect(op).toEqual({ ...input, localSeq: 1, commitSeq: null });
      expect(database.prepare("SELECT createdAt FROM op").get()).toEqual({
        createdAt: DateTime.formatIso(input.createdAt),
      });
    });
  });

  it("requires record data for edits and rejects it for merges", async () => {
    const edit = {
      ...editInput(),
      localSeq: 1,
      commitSeq: null,
    };

    const merge = {
      ...edit,
      _tag: OplogTables.OpTag.make("merge"),
      recordId: null,
      payload: null,
    };

    expect(await Effect.runPromise(OplogTables.decodeOps([edit, merge]))).toEqual([edit, merge]);

    for (const row of [
      { ...edit, recordId: null },
      { ...edit, payload: null },
      { ...merge, recordId: edit.recordId },
      { ...merge, payload: edit.payload },
    ]) {
      expect(Exit.isFailure(await Effect.runPromiseExit(OplogTables.decodeOp(row)))).toBe(true);
    }
  });

  it("rejects empty batches and inconsistent columns before building SQL", () => {
    // @ts-expect-error Empty batches have no insertable rows.
    expect(() => DB.values(OplogTables.op, [])).toThrow("at least one row");
    expect(() => {
      return DB.values(OplogTables.op, [editInput(), { ...editInput(), commitSeq: 1 }]);
    }).toThrow("same columns");
  });

  it("encodes record writes and decodes returning, selected and nested rows", async () => {
    await withDatabase(async (database, executor) => {
      const createdAt = DateTime.makeUnsafe("2026-10-15T12:00:00.000Z");
      const content = { type: "doc", attrs: { pluginSpecific: ["kept", 42] } };

      const [inserted] = await Effect.runPromise(
        executor.execute(
          Query.insert(Tables.records, {
            id: RecordSchema.Id.make("note"),
            title: null,
            content,
            text: "body",
            createdAt,
            updatedAt: createdAt,
            lastEventLocalSeq: 0,
          }).pipe(Query.returning(Tables.records.columns)),
        ),
      );

      expectTypeOf(inserted!.id).toEqualTypeOf<RecordSchema.Id>();
      expectTypeOf(inserted!.createdAt).toEqualTypeOf<DateTime.Utc>();
      expectTypeOf(inserted!.content).toEqualTypeOf<UnknownNodeJSON>();
      expect(inserted!.content).toEqual(content);
      expect(DateTime.formatIso(inserted!.createdAt)).toBe(DateTime.formatIso(createdAt));
      expect(database.prepare("SELECT content, createdAt, updatedAt FROM records").get()).toEqual({
        content: JSON.stringify(content),
        createdAt: DateTime.formatIso(createdAt),
        updatedAt: DateTime.formatIso(createdAt),
      });

      const updatedAt = DateTime.add(createdAt, { minutes: 1 });
      await Effect.runPromise(
        executor.execute(
          Query.update(Tables.records, { updatedAt, title: undefined }).pipe(
            Query.where(Query.eq(Tables.records.id, "note")),
          ),
        ),
      );

      const selection = Query.select({
        content: Tables.records.content,
        updatedAt: Tables.records.updatedAt,
      }).pipe(Query.from(Tables.records));

      const json = SqliteJson.make({});

      const [row] = await Effect.runPromise(
        executor.execute(Query.select({ records: json.jsonArrayFrom(selection) })),
      );

      expect(row!.records[0]!.content).toEqual(content);
      expect(DateTime.formatIso(row!.records[0]!.updatedAt)).toBe(DateTime.formatIso(updatedAt));
    });
  });

  it("parses content JSON without enforcing an editor document structure", async () => {
    await withDatabase(async (database, executor) => {
      const insert = database.prepare(`INSERT INTO records
        (id, content, text, createdAt, updatedAt, lastEventLocalSeq)
        VALUES (?, ?, '', '2026-10-15', '2026-10-15', 0)`);

      const values = [{ arbitrary: true }, [], "text", null];

      for (const [index, value] of values.entries())
        insert.run(String(index), JSON.stringify(value));

      const rows = await Effect.runPromise(
        executor.execute(
          Query.select({ content: Tables.records.content }).pipe(
            Query.from(Tables.records),
            Query.orderBy(Tables.records.id),
          ),
        ),
      );

      expect(rows.map((row) => row.content)).toEqual(values);
      database.exec("UPDATE records SET content = 'not JSON' WHERE id = '0'");
      expect(
        Exit.isFailure(
          await Effect.runPromiseExit(
            executor.execute(
              Query.select({ content: Tables.records.content }).pipe(Query.from(Tables.records)),
            ),
          ),
        ),
      ).toBe(true);
    });
  });

  it("keeps BooleanFromBit storage and the existing integer filter", async () => {
    await withDatabase(async (database, executor) => {
      database.exec(`INSERT INTO records
        (id, content, text, createdAt, updatedAt, lastEventLocalSeq)
        VALUES ('note', '{}', '', '2026-10-15', '2026-10-15', 0)`);
      await Effect.runPromise(
        executor.execute(Query.update(Tables.records, { attrs_valid: true })),
      );
      expect(database.prepare("SELECT attrs_valid FROM records").get()).toEqual({ attrs_valid: 1 });
      expect(
        await Effect.runPromise(
          executor.execute(
            Query.select({ valid: Tables.records.attrs_valid }).pipe(
              Query.from(Tables.records),
              Query.where(Query.eq(Tables.records.attrs_valid, 1)),
            ),
          ),
        ),
      ).toEqual([{ valid: true }]);
    });
  });

  it("uses column codecs for dates, binary and JSON in bulk VALUES", async () => {
    await withDatabase(async (database, executor) => {
      const createdAt = DateTime.makeUnsafe("2026-10-15T12:00:00.000Z");
      const payload = new Uint8Array([0, 1, 255]);

      const rows = ["one", "two"].map((id) => ({
        ...editInput(),
        id: OplogTables.OpId.make(id),
        payload,
        createdAt,
      }));

      if (!rows[0]) throw new Error("Expected event fixtures");

      const events = await Effect.runPromise(
        executor.execute(
          Query.insert(OplogTables.op).pipe(
            Query.from(DB.values(OplogTables.op, [rows[0], ...rows.slice(1)])),
            Query.returning(OplogTables.op.columns),
          ),
        ),
      );

      expect(events).toHaveLength(2);
      expect(events[0]!.payload).toEqual(payload);
      expect(DateTime.formatIso(events[1]!.createdAt)).toBe(DateTime.formatIso(createdAt));
      expect(
        database.prepare("SELECT createdAt, hex(payload) AS bytes FROM op LIMIT 1").get(),
      ).toEqual({
        createdAt: DateTime.formatIso(createdAt),
        bytes: "0001FF",
      });

      const value = AttrsSchema.PropVal.cases.number.make({ val: 42 });
      await Effect.runPromise(
        executor.execute(
          Query.insert(Tables.props).pipe(
            Query.from(
              DB.values(Tables.props, [
                {
                  recordId: RecordSchema.Id.make("note"),
                  path: [RecordSchema.Id.make("rule")],
                  propId: RecordSchema.Id.make("number"),
                  value,
                },
                {
                  recordId: RecordSchema.Id.make("note"),
                  path: [],
                  propId: RecordSchema.Id.make("null"),
                  value: null,
                },
              ]),
            ),
          ),
        ),
      );
      expect(
        database.prepare("SELECT path, value FROM props WHERE propId = 'number'").get(),
      ).toEqual({
        path: '["rule"]',
        value: JSON.stringify(value),
      });
      expect(
        await Effect.runPromise(
          executor.execute(
            Query.select(Tables.props.columns).pipe(
              Query.from(Tables.props),
              Query.orderBy(Tables.props.propId),
            ),
          ),
        ),
      ).toEqual([
        { recordId: "note", path: [], propId: "null", value: null },
        { recordId: "note", path: ["rule"], propId: "number", value },
      ]);
    });
  });

  it("decodes rule expectations through columns and rejects invalid stored IDs", async () => {
    await withDatabase(async (database, executor) => {
      const expectation: Tables.RuleExpect = {
        ruleId: RecordSchema.Id.make("rule"),
        propId: RecordSchema.Id.make("prop"),
        value: AttrsSchema.RuleExpectation.cases.required.make({}),
      };

      const rows = await Effect.runPromise(
        executor.execute(
          Query.insert(Tables.ruleExpects).pipe(
            Query.from(DB.values(Tables.ruleExpects, expectation)),
            Query.returning(Tables.ruleExpects.columns),
          ),
        ),
      );

      expectTypeOf(rows[0]!.propId).toEqualTypeOf<RecordSchema.Id>();
      expect(rows).toEqual([expectation]);
      expect(database.prepare("SELECT value FROM rule_expects").get()).toEqual({
        value: '{"_tag":"required"}',
      });

      database.exec("UPDATE rule_expects SET propId = ''");
      expect(
        Exit.isFailure(
          await Effect.runPromiseExit(
            executor.execute(
              Query.select(Tables.ruleExpects.columns).pipe(Query.from(Tables.ruleExpects)),
            ),
          ),
        ),
      ).toBe(true);

      database.exec("INSERT INTO props VALUES ('', '[]', 'prop', NULL)");
      expect(
        Exit.isFailure(
          await Effect.runPromiseExit(
            executor.execute(Query.select(Tables.props.columns).pipe(Query.from(Tables.props))),
          ),
        ),
      ).toBe(true);
    });
  });

  it("rejects malformed stored dates and retains the content TEXT column", async () => {
    await withDatabase(async (database, executor) => {
      expect(
        database
          .prepare("SELECT type FROM pragma_table_info('records') WHERE name = 'content'")
          .get(),
      ).toEqual({ type: "TEXT" });
      database.exec(
        "INSERT INTO op (branchId, _tag, recordId, payload, createdAt, id) VALUES ('draft', 'edit', 'note', x'00', 'bad date', 'bad')",
      );
      expect(
        Exit.isFailure(
          await Effect.runPromiseExit(
            executor.execute(Query.select(OplogTables.op.columns).pipe(Query.from(OplogTables.op))),
          ),
        ),
      ).toBe(true);
    });
  });
});

function checkValueTypes() {
  expectTypeOf<OpFilter.Filter["branchId"]>().toEqualTypeOf<OplogTables.BranchId>();
  expectTypeOf<OpFilter.Filter["recordId"]>().toEqualTypeOf<RecordSchema.Id>();
  // @ts-expect-error Limits apply to the query, not the WHERE clause.
  OpFilter.filter({ limit: 1 });
  const filter: Filters.Optional<OpFilter.Filter> = {};
  // @ts-expect-error Each filter field needs a predicate, even when its value is optional.
  Filters.whenDefined(filter, { pending: () => Query.isNull(OplogTables.op.commitSeq) });

  // @ts-expect-error Dates must be domain DateTime values.
  DB.values(OplogTables.op, { ...editInput(), createdAt: "2026-10-15" });
  // @ts-expect-error Binary payloads must be Uint8Array values.
  DB.values(OplogTables.op, { ...editInput(), payload: "bytes" });
  // @ts-expect-error A branch ID cannot identify an operation.
  DB.values(OplogTables.op, { ...editInput(), id: OplogTables.BranchId.make("draft") });
  const { branchId, _tag, ...fields } = editInput();
  // @ts-expect-error Every operation must specify its branch.
  DB.values(OplogTables.op, { ...fields, _tag });
  // @ts-expect-error Every operation must specify its tag.
  DB.values(OplogTables.op, { ...fields, branchId });
  // @ts-expect-error Unknown columns are rejected.
  DB.values(OplogTables.op, { ...editInput(), typo: "unknown" });
  DB.values(Tables.props, {
    recordId: RecordSchema.Id.make("note"),
    path: [],
    propId: RecordSchema.Id.make("number"),
    value: {
      ...AttrsSchema.PropVal.cases.number.make({ val: 42 }),
      // @ts-expect-error JSON fields retain their schema's value types.
      val: "wrong",
    },
  });
}

void checkValueTypes;

function editInput() {
  return {
    id: OplogTables.OpId.make("edit"),
    branchId: OplogTables.BranchId.make("draft"),
    _tag: OplogTables.OpTag.make("edit"),
    recordId: RecordSchema.Id.make("note"),
    payload: new Uint8Array([1, 2]),
    createdAt: DateTime.makeUnsafe("2026-10-15T12:00:00.000Z"),
  };
}

async function withDatabase(
  run: (database: DatabaseSync, executor: ReturnType<typeof makeExecutor>) => Promise<void>,
) {
  const database = new DatabaseSync(":memory:");
  const executor = makeExecutor(database);

  try {
    for (const table of [Tables.records, OplogTables.op, Tables.props, Tables.ruleExpects])
      await Effect.runPromise(executor.execute(Query.createTable(table)));
    await run(database, executor);
  } finally {
    database.close();
  }
}

function makeExecutor(database: DatabaseSync) {
  return Sqlite.Executor.make({
    driver: Sqlite.Executor.driver((statement) => {
      return Effect.try(() => {
        return database
          .prepare(statement.sql)
          .all(...statement.params.map((value) => nativeParameter(value)));
      });
    }),
  });
}

const nativeParameter = Schema.decodeUnknownSync(
  Schema.Union([Schema.Null, Schema.String, Schema.Number, Schema.BigInt, Schema.Uint8Array]),
);
