import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Attrs } from "@manotes/shared/attrs.service";
import { DB } from "@manotes/shared/db.service";
import { EventLog } from "@manotes/shared/event-log.service";
import { EventRepo } from "@manotes/shared/event.repo";
import { ExecuteApi } from "@manotes/shared/execute-api";
import { MaterializationCheckpointRepo } from "@manotes/shared/materialization-checkpoint.repo";
import { Materializer } from "@manotes/shared/materializer.service";
import { Migrator } from "@manotes/shared/migrator";
import { Oplog } from "@manotes/shared/oplog";
import { OplogDB } from "@manotes/shared/oplog-db.service";
import { OplogTables } from "@manotes/shared/oplog.tables";
import { OpRepo } from "@manotes/shared/oplog/op.repo";
import { ParentRepo } from "@manotes/shared/oplog/parent.repo";
import { PropDef } from "@manotes/shared/prop-def.service";
import { ProsemirrorEncode } from "@manotes/shared/prosemirror/encode";
import { RecordRepo } from "@manotes/shared/record.repo";
import { RecordSchema } from "@manotes/shared/record.schema";
import { RuleRecord } from "@manotes/shared/rule-record.service";
import { Array, DateTime, Effect, Fiber, Layer, Option, type Scope, Stream, Struct } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { Query } from "effect-qb";
import { describe, expect, it } from "vite-plus/test";
import { NodeTestRuntime } from "./node-runtime";

describe("operation parents and branch heads", () => {
  const Edit = OplogTables.Op.cases.edit.mapFields(Struct.omit(["localSeq"]));
  const main = OplogTables.BranchId.make("main");
  const draft = OplogTables.BranchId.make("draft");
  const createdAt = DateTime.makeUnsafe("2026-05-01T10:00:00.000Z");

  it("keeps the fork point on main and merges only the approved draft head", async () => {
    await runTest(
      Effect.gen(function* () {
        const oplog = yield* Oplog.Service;
        const ops = yield* OpRepo.Service;
        const parents = yield* ParentRepo.Service;

        expect(yield* ops.findHeads({ branchId: main })).toEqual([]);
        expect(yield* ops.history({ heads: [] })).toEqual([]);
        const a = yield* oplog.append({ op: edit("a", main), parentIds: [] });
        const b = yield* oplog.append({ op: edit("b", draft), parentIds: [a.id] });
        expect(yield* parents.find(a.id)).toEqual([]);
        expect(yield* parents.find(b.id)).toEqual([a.id]);
        expect(yield* ops.findHeads({ branchId: main })).toEqual([a.id]);
        expect(yield* ops.findHeads({ branchId: draft })).toEqual([b.id]);

        const c = yield* oplog.append({ op: edit("c", draft), parentIds: [b.id] });
        const d = yield* oplog.append({ op: edit("d", draft), parentIds: [b.id] });
        expect(yield* ops.findHeads({ branchId: draft })).toEqual([c.id, d.id]);
        expect(yield* ops.history({ heads: [d.id, c.id, c.id] })).toEqual([a.id, b.id, c.id, d.id]);

        const mergeId = Option.getOrThrow(
          yield* oplog.merge({ sourceHeads: [c.id], targetBranchId: main }),
        );

        expect(yield* ops.find({ filter: { tag: "merge" } })).toMatchObject([
          { id: mergeId, branchId: main, recordId: null, payload: null, commitSeq: null },
        ]);
        expect(yield* parents.find(mergeId)).toEqual([a.id, c.id]);
        expect(yield* ops.findHeads({ branchId: main })).toEqual([mergeId]);
        expect(yield* ops.history({ heads: [mergeId] })).toEqual([a.id, b.id, c.id, mergeId]);
        expect(yield* ops.findHeads({ branchId: draft })).toEqual([c.id, d.id]);

        const targetHeads = [mergeId];
        expect(yield* oplog.diff({ sourceHeads: [c.id], targetHeads })).toEqual([]);
        expect(yield* oplog.diff({ sourceHeads: [c.id, d.id], targetHeads })).toEqual([d.id]);

        const e = yield* oplog.edit({
          branchId: draft,
          recordId: RecordSchema.Id.make("another-note"),
          payload: encodeParagraph("E"),
          createdAt,
        });

        expect(yield* parents.find(e.id)).toEqual([c.id, d.id]);
        expect(yield* ops.findHeads({ branchId: main })).toEqual([mergeId]);
        expect(yield* ops.findHeads({ branchId: draft })).toEqual([e.id]);
        expect(yield* ops.history({ heads: [e.id] })).toEqual([a.id, b.id, c.id, d.id, e.id]);
        expect(yield* oplog.diff({ sourceHeads: [e.id], targetHeads })).toEqual([d.id, e.id]);
      }),
    );
  });

  it("materializes an approved draft on main even when its edits precede the checkpoint", async () => {
    await runTest(
      Effect.gen(function* () {
        const oplog = yield* Oplog.Service;
        const events = yield* EventRepo.Service;
        const records = yield* RecordRepo.Service;
        const materializer = yield* Materializer.Service;
        const checkpoint = yield* MaterializationCheckpointRepo.Service;
        const recordId = RecordSchema.Id.make("note");
        const otherId = RecordSchema.Id.make("other");

        const a = yield* oplog.append({ op: edit("A", main), parentIds: [] });
        const x = yield* oplog.append({ op: edit("X", draft), parentIds: [a.id] });

        const y = yield* oplog.edit({
          branchId: draft,
          recordId: otherId,
          createdAt,
          payload: encodeParagraph("Y"),
        });

        const d = yield* oplog.append({ op: edit("D", main), parentIds: [a.id] });
        yield* oplog.append({ op: edit("Z", draft), parentIds: [y.id] });

        yield* materializer.catchUp();
        expect(yield* checkpoint.getLastAppliedLocalSeq()).toBe(d.localSeq);
        expect((yield* records.getById(recordId)).text).not.toContain("X");
        expect(yield* records.findById(otherId)).toEqual(Option.none());

        const updates = yield* events.streamUpdatesForRecord({
          recordId,
          afterLocalSeq: d.localSeq,
        });

        const incoming = yield* updates.pipe(
          Stream.flattenIterable,
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped,
        );

        yield* materializer.start().pipe(Effect.forkScoped);
        yield* oplog.merge({ sourceHeads: [y.id], targetBranchId: main });
        const mergeSeq = yield* events.getMaxLocalSeq();
        yield* checkpoint.waitUntilAtLeast(mergeSeq);

        const note = yield* records.getById(recordId);
        expect(note.text).toContain("A");
        expect(note.text).toContain("D");
        expect(note.text).toContain("X");
        expect(note.text).not.toContain("Z");
        expect(note.lastEventLocalSeq).toBe(mergeSeq);
        expect(yield* records.getById(otherId)).toMatchObject({
          text: "Y",
          lastEventLocalSeq: mergeSeq,
        });
        expect((yield* events.listAllForBackup()).map((event) => event.id)).toEqual([
          a.id,
          x.id,
          y.id,
          d.id,
        ]);

        const next = yield* events.create({
          recordId,
          createdAt,
          payload: encodeParagraph("Next"),
        });

        expect((yield* Fiber.join(incoming)).map((event) => event.id)).toEqual([x.id, next.id]);
      }),
    );
  });

  it("catches up a record already materialized past the global checkpoint", async () => {
    await runTest(
      Effect.gen(function* () {
        const oplog = yield* Oplog.Service;
        const events = yield* EventRepo.Service;
        const records = yield* RecordRepo.Service;
        const materializer = yield* Materializer.Service;
        const recordId = RecordSchema.Id.make("note");

        const a = yield* oplog.append({ op: edit("A", main), parentIds: [] });
        const x = yield* oplog.append({ op: edit("X", draft), parentIds: [a.id] });
        const d = yield* oplog.append({ op: edit("D", main), parentIds: [a.id] });
        yield* materializer.materializeRecordUpTo({ recordId, upToLocalSeq: d.localSeq });

        yield* oplog.merge({ sourceHeads: [x.id], targetBranchId: main });
        yield* materializer.catchUp();

        const note = yield* records.getById(recordId);
        expect(note.text.split("").toSorted()).toEqual(["A", "D", "X"]);
        expect(note.lastEventLocalSeq).toBe(yield* events.getMaxLocalSeq());
        const revisions = yield* events.streamForRecord(recordId);
        const history = Option.getOrThrow(yield* Stream.runHead(revisions));
        expect(history.map((event) => event.id)).toEqual([a.id, x.id, d.id]);
      }),
    );
  });

  it("reveals older edits at the merge that first brings them onto a branch", async () => {
    await runTest(
      Effect.gen(function* () {
        const oplog = yield* Oplog.Service;
        const ops = yield* OpRepo.Service;
        const a = yield* oplog.append({ op: edit("a", main), parentIds: [] });
        const b = yield* oplog.append({ op: edit("b", main), parentIds: [a.id] });
        const x = yield* oplog.append({ op: edit("x", draft), parentIds: [b.id] });
        const y = yield* oplog.append({ op: edit("y", draft), parentIds: [x.id] });
        const d = yield* oplog.append({ op: edit("d", main), parentIds: [b.id] });
        const z = yield* oplog.append({ op: edit("z", draft), parentIds: [y.id] });

        yield* oplog.merge({ sourceHeads: [y.id], targetBranchId: main });
        const firstMerge = yield* ops.getMaxLocalSeq();
        yield* oplog.merge({ sourceHeads: [z.id], targetBranchId: main });
        const secondMerge = yield* ops.getMaxLocalSeq();

        // Read both checkpoints after the branch has advanced past the first merge.
        expect(
          yield* oplog.visibleEdits({
            branchId: main,
            afterLocalSeq: d.localSeq,
            upToLocalSeq: firstMerge,
          }),
        ).toEqual([x, y]);
        expect(
          yield* oplog.visibleEdits({
            branchId: main,
            afterLocalSeq: firstMerge,
            upToLocalSeq: secondMerge,
          }),
        ).toEqual([z]);
        expect(
          yield* oplog.visibleEdits({
            branchId: main,
            afterLocalSeq: 0,
            upToLocalSeq: firstMerge,
          }),
        ).toEqual([a, b, x, y, d]);
        expect(
          yield* oplog.visibleEdits({
            branchId: draft,
            afterLocalSeq: 0,
            upToLocalSeq: x.localSeq,
          }),
        ).toEqual([a, b, x]);
        expect(
          yield* oplog.visibleEdits({
            branchId: draft,
            afterLocalSeq: z.localSeq,
            upToLocalSeq: secondMerge,
          }),
        ).toEqual([]);
      }),
    );
  });

  it("links local edits to all main heads, including imported backup edits", async () => {
    await runTest(
      Effect.gen(function* () {
        const events = yield* EventRepo.Service;
        const ops = yield* OpRepo.Service;
        const parents = yield* ParentRepo.Service;

        const note = {
          recordId: RecordSchema.Id.make("note"),
          payload: encodeParagraph("Note"),
          createdAt,
        };

        const first = yield* events.create(note);
        expect(yield* parents.find(OplogTables.OpId.make(first.id))).toEqual([]);
        const second = yield* events.create({ ...note, id: "local" });
        yield* events.markCommitted({ eventId: second.id, commitSeq: 1 });
        expect(yield* parents.find(OplogTables.OpId.make("local"))).toEqual([first.id]);

        yield* events.importBackupEvents([{ ...note, id: "backup" }]);
        expect(yield* parents.find(OplogTables.OpId.make("backup"))).toEqual([]);

        const next = yield* events.create({ ...note, recordId: RecordSchema.Id.make("other") });
        expect(yield* parents.find(OplogTables.OpId.make(next.id))).toEqual(["backup", "local"]);
        expect(yield* ops.findHeads({ branchId: main })).toEqual([next.id]);
      }),
    );
  });

  it("merges the reviewed source into all current target heads exactly once", async () => {
    await runTest(
      Effect.gen(function* () {
        const oplog = yield* Oplog.Service;
        const ops = yield* OpRepo.Service;
        const parents = yield* ParentRepo.Service;
        const a = yield* oplog.append({ op: edit("a", main), parentIds: [] });
        const b = yield* oplog.append({ op: edit("b", draft), parentIds: [a.id] });
        const reviewed = yield* ops.findHeads({ branchId: draft });

        const c = yield* oplog.append({ op: edit("c", main), parentIds: [a.id] });
        const d = yield* oplog.append({ op: edit("d", main), parentIds: [a.id] });
        const e = yield* oplog.append({ op: edit("e", draft), parentIds: [b.id] });

        const mergeId = Option.getOrThrow(
          yield* oplog.merge({ sourceHeads: reviewed, targetBranchId: main }),
        );

        expect(yield* parents.find(mergeId)).toEqual([b.id, c.id, d.id]);
        expect(
          yield* oplog.visibleEdits({
            branchId: main,
            afterLocalSeq: d.localSeq,
            upToLocalSeq: yield* ops.getMaxLocalSeq(),
          }),
        ).toEqual([b]);
        expect(yield* oplog.diff({ sourceHeads: [e.id], targetHeads: [mergeId] })).toEqual([e.id]);
        expect(yield* oplog.merge({ sourceHeads: reviewed, targetBranchId: main })).toEqual(
          Option.none(),
        );
        expect(yield* ops.findHeads({ branchId: main })).toEqual([mergeId]);
      }),
    );
  });

  it("merges multiple approved heads into a new branch without duplicate parents", async () => {
    await runTest(
      Effect.gen(function* () {
        const oplog = yield* Oplog.Service;
        const ops = yield* OpRepo.Service;
        const parents = yield* ParentRepo.Service;
        const a = yield* oplog.append({ op: edit("a", main), parentIds: [] });
        const b = yield* oplog.append({ op: edit("b", main), parentIds: [] });

        expect(yield* oplog.merge({ sourceHeads: [], targetBranchId: draft })).toEqual(
          Option.none(),
        );

        const mergeId = Option.getOrThrow(
          yield* oplog.merge({ sourceHeads: [b.id, a.id, b.id], targetBranchId: draft }),
        );

        expect(yield* parents.find(mergeId)).toEqual([a.id, b.id]);
        expect(yield* ops.findHeads({ branchId: draft })).toEqual([mergeId]);
        expect(yield* ops.findHeads({ branchId: main })).toEqual([a.id, b.id]);
      }),
    );
  });

  it("rolls back a merge if an approved head is missing", async () => {
    await runTest(
      Effect.gen(function* () {
        const oplog = yield* Oplog.Service;
        const ops = yield* OpRepo.Service;
        const a = yield* oplog.append({ op: edit("a", main), parentIds: [] });
        const b = yield* oplog.append({ op: edit("b", draft), parentIds: [a.id] });
        const missing = OplogTables.OpId.make("missing");

        const error = yield* Effect.flip(
          oplog.merge({ sourceHeads: [b.id, missing], targetBranchId: main }),
        );

        expect(error).toBeInstanceOf(ParentRepo.InvalidParentsError);
        expect(yield* ops.findHeads({ branchId: main })).toEqual([a.id]);
        expect(yield* ops.find({ filter: { tag: "merge" } })).toEqual([]);
      }),
    );
  });

  it("diffs the selected heads even after the source branch advances", async () => {
    await runTest(
      Effect.gen(function* () {
        const oplog = yield* Oplog.Service;
        const a = yield* oplog.append({ op: edit("a", main), parentIds: [] });
        const b = yield* oplog.append({ op: edit("b", draft), parentIds: [a.id] });
        const c = yield* oplog.append({ op: edit("c", main), parentIds: [a.id] });
        const d = yield* oplog.append({ op: edit("d", draft), parentIds: [b.id] });

        expect(yield* oplog.diff({ sourceHeads: [b.id], targetHeads: [c.id] })).toEqual([b.id]);
        expect(yield* oplog.diff({ sourceHeads: [c.id], targetHeads: [b.id] })).toEqual([c.id]);
        expect(yield* oplog.diff({ sourceHeads: [], targetHeads: [c.id] })).toEqual([]);
        expect(yield* oplog.diff({ sourceHeads: [d.id], targetHeads: [] })).toEqual([
          a.id,
          b.id,
          d.id,
        ]);
      }),
    );
  });

  it("rejects incomplete history when one of the heads is missing", async () => {
    await runTest(
      Effect.gen(function* () {
        const oplog = yield* Oplog.Service;
        const ops = yield* OpRepo.Service;
        const a = yield* oplog.append({ op: edit("a", main), parentIds: [] });
        const missing = OplogTables.OpId.make("missing");

        const error = yield* Effect.flip(ops.history({ heads: [a.id, missing] }));
        expect(error).toBeInstanceOf(DB.NotFoundError);
      }),
    );
  });

  it("rolls back the operation and its links if any parent is invalid", async () => {
    await runTest(
      Effect.gen(function* () {
        const oplog = yield* Oplog.Service;
        const ops = yield* OpRepo.Service;
        const parents = yield* ParentRepo.Service;
        const a = yield* oplog.append({ op: edit("a", main), parentIds: [] });
        const b = edit("b", main);

        for (const invalid of [OplogTables.OpId.make("missing"), b.id]) {
          const error = yield* Effect.flip(oplog.append({ op: b, parentIds: [a.id, invalid] }));

          expect(error).toBeInstanceOf(ParentRepo.InvalidParentsError);
          expect(yield* parents.find(b.id)).toEqual([]);
          expect(yield* ops.findHeads({ branchId: main })).toEqual([a.id]);
        }

        yield* oplog.append({ op: b, parentIds: [a.id] });
        const cycle = yield* Effect.flip(parents.insert({ opId: a.id, parentIds: [b.id] }));
        expect(cycle).toBeInstanceOf(ParentRepo.InvalidParentsError);
        expect(yield* ops.findHeads({ branchId: main })).toEqual([b.id]);
      }),
    );
  });

  it("can join more heads than fit in one SQLite batch", async () => {
    await runTest(
      Effect.gen(function* () {
        const oplog = yield* Oplog.Service;
        const ops = yield* OpRepo.Service;
        const parents = yield* ParentRepo.Service;
        const root = edit("root", main);

        const roots = Array.makeBy(1_000, (i) => ({
          ...root,
          id: OplogTables.OpId.make(`root-${i}`),
        }));

        yield* ops.insertMany(roots);
        const heads = yield* ops.findHeads({ branchId: main });
        expect(heads).toHaveLength(roots.length);
        expect(yield* ops.history({ heads })).toEqual(roots.map((op) => op.id));

        const visible = yield* oplog.visibleEdits({
          branchId: main,
          afterLocalSeq: 0,
          upToLocalSeq: yield* ops.getMaxLocalSeq(),
        });

        expect(visible.map((op) => op.id)).toEqual(roots.map((op) => op.id));

        const next = edit("next", main);
        const missing = OplogTables.OpId.make("missing");

        const error = yield* Effect.flip(
          oplog.append({ op: next, parentIds: [...heads, missing] }),
        );

        expect(error).toBeInstanceOf(ParentRepo.InvalidParentsError);
        expect(yield* parents.find(next.id)).toEqual([]);

        yield* oplog.append({ op: next, parentIds: heads });
        expect(yield* parents.find(next.id)).toEqual(heads);
        expect(yield* ops.findHeads({ branchId: main })).toEqual([next.id]);
      }),
    );
  });

  function edit(id: string, branchId: OplogTables.BranchId): OpRepo.Insert {
    return Edit.make({
      id: OplogTables.OpId.make(id),
      branchId,
      recordId: RecordSchema.Id.make("note"),
      payload: encodeParagraph(id),
      createdAt,
      commitSeq: null,
    });
  }
});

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
        const materializer = yield* Materializer.Service;
        const checkpoint = yield* MaterializationCheckpointRepo.Service;
        yield* materializer.catchUp();
        expect(yield* checkpoint.getLastAppliedLocalSeq()).toBe(edit.localSeq);

        yield* db.execute(
          Query.insert(OplogTables.op, {
            id: OplogTables.OpId.make("merge"),
            branchId: OplogTables.BranchId.make("main"),
            _tag: OplogTables.OpTag.make("merge"),
            createdAt,
          }),
        );

        const mergeSeq = yield* events.getMaxLocalSeq();
        expect(mergeSeq).toBe(edit.localSeq + 2);
        yield* materializer.catchUp();
        expect(yield* checkpoint.getLastAppliedLocalSeq()).toBe(mergeSeq);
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
        const ops = yield* OpRepo.Service;

        const edit = {
          recordId: RecordSchema.Id.make("note"),
          createdAt: DateTime.makeUnsafe("2026-05-01T10:00:00.000Z"),
          payload: encodeParagraph("Note"),
        };

        const first = yield* events.create(edit);
        const second = yield* events.create(edit);
        yield* events.markCommitted({ eventId: second.id, commitSeq: 1 });
        const third = yield* events.create(edit);
        yield* events.markCommitted({ eventId: third.id, commitSeq: 2 });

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

        const concurrent = yield* baseEventRepo.create({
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

        const flush = Effect.forEach(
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
        );

        const parents = yield* ParentRepo.Service;
        const failedPublish = oplogDb.transaction(flush.pipe(Effect.andThen(Effect.fail("abort"))));
        expect(yield* Effect.flip(failedPublish)).toBe("abort");
        expect(yield* baseEventRepo.getMaxLocalSeq()).toBe(baseLocalSeq + 1);

        for (const event of pendingEvents) {
          expect(yield* parents.find(OplogTables.OpId.make(event.id))).toEqual([]);
        }

        yield* oplogDb.transaction(flush);
        expect(yield* baseEventRepo.getMaxLocalSeq()).toBe(baseLocalSeq + 3);
        let previousId = concurrent.id;

        for (const event of pendingEvents) {
          expect(yield* parents.find(OplogTables.OpId.make(event.id))).toEqual([previousId]);
          previousId = event.id;
        }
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

          const stream = yield* log.streamBatchMaxLocalSeq({
            afterLocalSeq: baseLocalSeq,
            limit: 10,
          });

          const nextEnd = yield* stream.pipe(
            Stream.filter((seq) => seq > baseLocalSeq),
            Stream.runHead,
            Effect.forkScoped,
          );

          yield* Effect.yieldNow;

          const created = yield* log.create({
            recordId: RecordSchema.Id.make("streamed"),
            payload: encodeParagraph("Arrived later"),
            createdAt: DateTime.makeUnsafe("2026-05-01T10:00:00.000Z"),
          });

          const upToLocalSeq = Option.getOrThrow(yield* Fiber.join(nextEnd));
          expect(upToLocalSeq).toBe(created.localSeq);
          expect(yield* log.visibleEdits({ afterLocalSeq: baseLocalSeq, upToLocalSeq })).toEqual([
            created,
          ]);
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
    | Oplog.Service
    | OpRepo.Service
    | ParentRepo.Service
    | EventLog.Service
    | EventRepo.Service
    | RecordRepo.Service
    | MaterializationCheckpointRepo.Service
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
      Effect.provide(
        Layer.mergeAll(
          MaterializationCheckpointRepo.Service.layer,
          Oplog.Service.layer,
          OpRepo.Service.layer,
          ParentRepo.Service.layer,
        ),
      ),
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
