import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Attrs } from "@manotes/shared/attrs.service";
import { DB } from "@manotes/shared/db.service";
import { EventLog } from "@manotes/shared/event-log.service";
import { EventRepo } from "@manotes/shared/event.repo";
import { ExecuteApi } from "@manotes/shared/execute-api";
import { Materializer } from "@manotes/shared/materializer.service";
import { Migrator } from "@manotes/shared/migrator";
import { OplogDB } from "@manotes/shared/oplog-db.service";
import { OplogTables } from "@manotes/shared/oplog.tables";
import { OpRepo } from "@manotes/shared/oplog/op.repo";
import { PropDef } from "@manotes/shared/prop-def.service";
import { ProsemirrorEncode } from "@manotes/shared/prosemirror/encode";
import { RecordRepo } from "@manotes/shared/record.repo";
import { RecordSchema } from "@manotes/shared/record.schema";
import { RuleRecord } from "@manotes/shared/rule-record.service";
import { Array, DateTime, Effect, Fiber, Layer, Option, type Scope, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { Query } from "effect-qb";
import { describe, expect, it } from "vite-plus/test";
import { NodeTestRuntime } from "./node-runtime";

describe("oplog/projection split and buffered event log", () => {
  it("migrates existing events to main without defaulting new operations", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const migrations = yield* NodeTestRuntime.oplogMigrations;

        yield* Migrator.migrate(migrations.slice(0, 1));
        yield* sql`INSERT INTO events (localSeq, id, commitSeq, recordId, payload, createdAt)
          VALUES (9, 'prior', 4, 'note', x'00FF', '2026-05-01T10:00:00.000Z')`;
        yield* Migrator.migrate(migrations);

        expect(
          yield* sql`SELECT id, branchId, _tag AS tag, localSeq, commitSeq, recordId, hex(payload) AS bytes FROM op`,
        ).toEqual([
          {
            id: "prior",
            branchId: "main",
            tag: "edit",
            localSeq: 9,
            commitSeq: 4,
            recordId: "note",
            bytes: "00FF",
          },
        ]);
        expect(
          yield* sql`SELECT name FROM pragma_table_info('op')
          WHERE name IN ('branchId', '_tag') AND "notnull" = 1 AND dflt_value IS NULL ORDER BY name`,
        ).toEqual([{ name: "_tag" }, { name: "branchId" }]);
      }).pipe(
        Effect.provide(SqliteClient.layer({ filename: ":memory:" })),
        Effect.provide(NodeServices.layer),
        Effect.provide(NodeCrypto.layer),
      ),
    );
  });

  it("only exposes edits on main to the existing event log", async () => {
    await runTest(
      Effect.gen(function* () {
        const events = yield* EventRepo.Service;
        const db = yield* OplogDB.Service;
        const createdAt = DateTime.makeUnsafe("2026-05-01T10:00:00.000Z");
        const recordId = RecordSchema.Id.make("note");

        const edit = yield* events.create({
          recordId,
          createdAt,
          payload: encodeParagraph("Main"),
        });

        yield* db.execute(
          Query.insert(OplogTables.op, {
            id: OplogTables.OpId.make("draft-edit"),
            branchId: OplogTables.BranchId.make("draft"),
            _tag: OplogTables.OpTag.make("edit"),
            recordId,
            payload: encodeParagraph("Draft"),
            createdAt,
          }),
        );
        yield* db.execute(
          Query.insert(OplogTables.op, {
            id: OplogTables.OpId.make("merge"),
            branchId: OplogTables.BranchId.make("main"),
            _tag: OplogTables.OpTag.make("merge"),
            createdAt,
          }),
        );

        expect(yield* events.getMaxLocalSeq()).toBe(edit.localSeq);
        expect(yield* events.findUpdatesForRecord(recordId)).toEqual([edit]);
        expect(yield* events.listAllForBackup()).toEqual([edit]);
        expect(yield* events.findPending(10)).toEqual([edit]);
        expect(yield* events.countPending()).toBe(1);

        for (const eventId of ["draft-edit", "merge"]) {
          expect(yield* events.findByEventId(eventId)).toEqual(Option.none());
          const error = yield* Effect.flip(events.markCommitted({ eventId, commitSeq: 1 }));
          expect(error).toBeInstanceOf(DB.NotFoundError);
          expect(yield* events.getLastCommitSeq()).toBe(0);
        }
      }),
    );
  });

  it("applies oplog filters before limiting reads and streams", async () => {
    await runTest(
      Effect.gen(function* () {
        const events = yield* EventRepo.Service;
        const ops = yield* OpRepo.Service.make;

        const edit = {
          recordId: RecordSchema.Id.make("note"),
          createdAt: DateTime.makeUnsafe("2026-05-01T10:00:00.000Z"),
          payload: encodeParagraph("Note"),
        };

        const first = yield* events.create(edit);
        const second = yield* events.create(edit);
        yield* events.markCommitted({ eventId: second.id, commitSeq: 1 });
        yield* events.create({ ...edit, commitSeq: 2 });

        expect(yield* events.findPending(10)).toEqual([first]);
        expect(yield* ops.find({ filter: { upToLocalSeq: 0 } })).toEqual([]);
        const range = { afterLocalSeq: first.localSeq, upToLocalSeq: second.localSeq };
        expect(yield* ops.find({ filter: range })).toMatchObject([{ id: second.id }]);

        const options = { filter: { pending: false }, limit: 1 };
        const rows = yield* ops.find(options);
        expect(rows).toMatchObject([{ id: second.id }]);
        const stream = yield* ops.stream(options);
        expect(Option.getOrThrow(yield* Stream.runHead(stream))).toEqual(rows);
      }),
    );
  });

  it("keeps projection DB free of oplog and legacy branch tables", async () => {
    await runTest(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;

        const rows = yield* sql<{ name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__effectdb_%' ORDER BY name
        `;

        expect(rows.map((row) => row.name)).toEqual([
          "backlinks",
          "materialization_checkpoint",
          "props",
          "records",
          "rule_expects",
        ]);
      }),
    );
  });

  it("buffers script writes over a bounded oplog snapshot and flushes atomically on publish", async () => {
    await runTest(
      Effect.gen(function* () {
        const baseEventRepo = yield* EventRepo.Service;
        const oplogDb = yield* OplogDB.Service;
        const createdAt = DateTime.makeUnsafe("2026-05-01T10:00:00.000Z");

        const existingId = RecordSchema.Id.make("existing");
        yield* baseEventRepo.create({
          recordId: existingId,
          payload: encodeParagraph("Existing note"),
          createdAt,
        });

        const baseLocalSeq = yield* baseEventRepo.getMaxLocalSeq();
        const buffered = yield* EventLog.makeBuffered(baseEventRepo, baseLocalSeq);

        // Concurrent write to oplog after fork must stay invisible to the branch snapshot.
        const concurrentId = RecordSchema.Id.make("concurrent");
        yield* baseEventRepo.create({
          recordId: concurrentId,
          payload: encodeParagraph("Concurrent note"),
          createdAt: DateTime.add(createdAt, { minutes: 1 }),
        });

        const branchLayer = Layer.fresh(
          Layer.mergeAll(
            RecordRepo.Service.layer,
            Materializer.Service.layer,
            PropDef.Service.layer,
            RuleRecord.Service.layer,
            Attrs.Service.layer,
          ).pipe(Layer.provideMerge(buffered.layer)),
        );

        yield* Effect.gen(function* () {
          const api: ExecuteApi.Api = yield* ExecuteApi.makeApi();
          const beforeList = yield* Effect.promise(() => api.list());
          expect(beforeList.map((item) => item.id)).toEqual([existingId]);

          const noteInit = ExecuteApi.CreateInit.members[0].make({});

          const createdId = yield* Effect.promise(() => {
            return api.createRecord(noteInit, [{ kind: "body.append", markdown: "Draft body" }]);
          });

          yield* Effect.promise(() => {
            return api.editRecord(existingId, [{ kind: "body.append", markdown: "\nUpdated" }]);
          });

          const afterList = yield* Effect.promise(() => api.list());
          expect(afterList.map((item) => item.id).toSorted()).toEqual(
            [createdId, existingId].toSorted(),
          );
          expect(afterList.find((item) => item.id === existingId)?.markdown).toContain("Updated");
        }).pipe(Effect.provide(branchLayer));

        // Nothing from the buffered script has touched OplogDB yet.
        expect(yield* baseEventRepo.getMaxLocalSeq()).toBe(baseLocalSeq + 1);
        const pendingEvents = yield* buffered.events;
        expect(pendingEvents).toHaveLength(2);

        // Flush buffered events into OplogDB in one transaction (simulating BranchService.publish).
        yield* oplogDb.transaction(
          Effect.forEach(
            pendingEvents,
            (event) => {
              return baseEventRepo.create({
                id: event.id,
                recordId: event.recordId,
                payload: event.payload,
                createdAt: event.createdAt,
              });
            },
            { concurrency: 1, discard: true },
          ),
        );

        expect(yield* baseEventRepo.getMaxLocalSeq()).toBe(baseLocalSeq + 3);
      }),
    );
  });

  it("drops buffered writes without modifying OplogDB when discarded", async () => {
    await runTest(
      Effect.gen(function* () {
        const baseEventRepo = yield* EventRepo.Service;
        const baseLocalSeq = yield* baseEventRepo.getMaxLocalSeq();
        const buffered = yield* EventLog.makeBuffered(baseEventRepo, baseLocalSeq);

        const branchLayer = Layer.fresh(
          Layer.mergeAll(
            RecordRepo.Service.layer,
            Materializer.Service.layer,
            PropDef.Service.layer,
            RuleRecord.Service.layer,
            Attrs.Service.layer,
          ).pipe(Layer.provideMerge(buffered.layer)),
        );

        yield* Effect.gen(function* () {
          const api: ExecuteApi.Api = yield* ExecuteApi.makeApi();
          const noteInit = ExecuteApi.CreateInit.members[0].make({});
          yield* Effect.promise(() => {
            return api.createRecord(noteInit, [{ kind: "body.append", markdown: "Aborted" }]);
          });
        }).pipe(Effect.provide(branchLayer));

        expect(yield* buffered.events).toHaveLength(1);
        expect(yield* baseEventRepo.getMaxLocalSeq()).toBe(baseLocalSeq);
        expect(yield* baseEventRepo.listAllForBackup()).toEqual([]);
      }),
    );
  });

  it("streams newly buffered events reactively when already caught up", async () => {
    await runTest(
      Effect.gen(function* () {
        const baseEventRepo = yield* EventRepo.Service;
        const baseLocalSeq = yield* baseEventRepo.getMaxLocalSeq();
        const buffered = yield* EventLog.makeBuffered(baseEventRepo, baseLocalSeq);

        yield* Effect.gen(function* () {
          const log = yield* EventLog.Service;
          const stream = yield* log.streamAfterGlobalId(baseLocalSeq, 10);

          const nextNonEmpty = yield* stream.pipe(
            Stream.filter(Array.isReadonlyArrayNonEmpty),
            Stream.runHead,
            Effect.forkScoped,
          );

          yield* Effect.yieldNow;

          const created = yield* log.create({
            recordId: RecordSchema.Id.make("streamed"),
            payload: encodeParagraph("Arrived later"),
            createdAt: DateTime.makeUnsafe("2026-05-01T10:00:00.000Z"),
          });

          const batch = yield* Fiber.join(nextNonEmpty);
          expect(Option.getOrThrow(batch)).toEqual([created]);
        }).pipe(Effect.provide(buffered.layer));
      }),
    );
  });
});

function encodeParagraph(text: string) {
  return ProsemirrorEncode.encodeDocument([
    {
      type: "paragraph",
      content: [{ type: "text", text }],
    },
  ]);
}

function runTest(
  program: Effect.Effect<
    void,
    unknown,
    | DB.Service
    | OplogDB.Service
    | EventLog.Service
    | EventRepo.Service
    | RecordRepo.Service
    | Materializer.Service
    | PropDef.Service
    | RuleRecord.Service
    | Attrs.Service
    | SqlClient.SqlClient
    | Scope.Scope
  >,
) {
  return Effect.runPromise(
    program.pipe(
      Effect.provide(NodeTestRuntime.runtimeLayer),
      Effect.provide(
        Layer.succeed(DB.Config, {
          localGraphId: "split-test",
          databasePath: ":memory:",
          oplogDatabasePath: ":memory:",
        }),
      ),
      Effect.provide(NodeServices.layer),
      Effect.provide(NodeCrypto.layer),
      Effect.provide(Reactivity.layer),
      Effect.scoped,
    ),
  );
}
