import * as Api from "@manotes/api";
import * as Model from "@manotes/model";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Attrs } from "@manotes/shared/attrs.service";
import { OpLogSrcBuffered } from "@manotes/shared/op-log-src.buffered";
import { ClientBranch } from "@manotes/shared/client-branch.service";
import { ClientRecordRepo } from "@manotes/shared/client-record.repo";
import { DB } from "@manotes/shared/db.service";
import { OpLogWriter } from "@manotes/shared/op-log-writer.service";
import { OpLog } from "@manotes/shared/op-log.service";
import { ExecuteApi } from "@manotes/shared/execute-api";
import { ExecuteScript } from "@manotes/shared/execute-script";
import { GraphBackupSchema } from "@manotes/shared/graph-backup/schema";
import { GraphBackup } from "@manotes/shared/graph-backup/service";
import { MaterializationCheckpointRepo } from "@manotes/shared/materialization-checkpoint.repo";
import { Materializer } from "@manotes/shared/materializer.service";
import { Migrator } from "@manotes/shared/migrator";
import { OpGraph } from "@manotes/shared/op-graph";
import { OplogDB } from "@manotes/shared/oplog-db.service";
import { OplogTables } from "@manotes/shared/oplog.tables";
import { OpRepo } from "@manotes/shared/oplog/op.repo";
import { ParentRepo } from "@manotes/shared/oplog/parent.repo";
import { PropDef } from "@manotes/shared/prop-def.service";
import { ProsemirrorEncode } from "@manotes/shared/prosemirror/encode";
import { RecordRepo } from "@manotes/shared/record.repo";
import { RecordDoc } from "@manotes/shared/record/doc";
import { RuleRecord } from "@manotes/shared/rule-record.service";
import {
  Array,
  Context,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  type Scope,
  Stream,
} from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { Query } from "effect-qb";
import { describe, expect, it } from "vite-plus/test";
import * as Y from "yjs";
import { NodeTestRuntime } from "./node-runtime";

describe("operation parents and branch heads", () => {
  const main = OplogTables.BranchId.make("main");
  const draft = OplogTables.BranchId.make("draft");
  const createdAt = DateTime.makeUnsafe("2026-05-01T10:00:00.000Z");

  it("restores a merged edit and keeps the next client edit open for review", async () => {
    const clientId = Model.RecordId.make("research");
    const recordId = Model.RecordId.make("garden");
    const sourceGraphDisplayName = "Balcony";

    const file = await runTest(
      Effect.gen(function* () {
        const writer = yield* OpLogWriter.Service;
        const branches = yield* ClientBranch.Service;
        const backups = yield* GraphBackup.Service;

        const opRepo = yield* OpRepo.Service;

        const first = yield* writer.edit({
          recordId,
          createdAt,
          payload: encodeParagraph("Garden"),
        });

        yield* opRepo.markCommitted({ opId: first.id, commitSeq: 1 });
        yield* runDraftScript(
          yield* branches.fork(clientId),
          'await api.editRecord("garden", [{ kind: "body.append", markdown: "Basil" }]);',
        );
        const review = Option.getOrThrow((yield* branches.preview(clientId)).review);
        expect(yield* review.merge()).toEqual(ClientBranch.MergeResult.Merged());

        yield* runDraftScript(
          yield* branches.fork(clientId),
          'await api.editRecord("garden", [{ kind: "body.append", markdown: "Thyme" }]);',
        );

        const backup = yield* backups.exportBackup({
          sourceGraphDisplayName,
          readFile: NodeTestRuntime.unexpectedFile,
        });

        return yield* GraphBackupSchema.encodeFile(backup);
      }),
    );

    expect(file).not.toContain("localSeq");
    expect(file).not.toContain("commitSeq");

    await runTest(
      Effect.gen(function* () {
        const backups = yield* GraphBackup.Service;
        const branches = yield* ClientBranch.Service;
        const opRepo = yield* OpRepo.Service;
        const materializer = yield* Materializer.Service;
        const records = yield* RecordRepo.Service;
        const backup = yield* GraphBackupSchema.decodeFile(file);
        expect(backup.sourceGraphDisplayName).toBe(sourceGraphDisplayName);
        expect(backup.ops.map((op) => op._tag)).toEqual(["edit", "edit", "merge", "edit"]);

        yield* backups.restore(backup, NodeTestRuntime.unexpectedFile);
        yield* materializer.catchUp();

        const exported = yield* backups.exportBackup({
          sourceGraphDisplayName,
          readFile: NodeTestRuntime.unexpectedFile,
        });

        expect(exported.ops).toEqual(backup.ops);
        expect(yield* opRepo.getLastCommitSeq()).toBe(0);
        expect(yield* opRepo.countPending()).toBe(backup.ops.length);
        const garden = yield* records.getById(recordId);
        expect(garden.text).toContain("Basil");
        expect(garden.text).not.toContain("Thyme");

        const pending = branches.streamPending();
        expect(yield* Stream.runHead(pending)).toEqual(Option.some([clientId]));
        const review = Option.getOrThrow((yield* branches.preview(clientId)).review);
        expect(review.changes[0]?.after.doc.textContent).toContain("Thyme");
        expect(yield* review.merge()).toEqual(ClientBranch.MergeResult.Merged());
        yield* materializer.catchUp();
        expect((yield* records.getById(recordId)).text).toContain("Thyme");
        expect(yield* Stream.runHead(pending)).toEqual(Option.some([]));
      }),
    );
  });

  it("restores a legacy stream across operation and parent batch boundaries", async () => {
    await runTest(
      Effect.gen(function* () {
        const backups = yield* GraphBackup.Service;
        const opRepo = yield* OpRepo.Service;

        const events = Array.makeBy(1001, (index) => ({
          id: String(index),
          recordId: Model.RecordId.make("garden"),
          createdAt,
          payload: new Uint8Array([0, 0]),
        }));

        const backup = GraphBackup.fromEvents({
          version: 2,
          sourceGraphDisplayName: "Dune",
          exportedAt: createdAt,
          events,
        });

        yield* backups.restore(backup, NodeTestRuntime.unexpectedFile);
        expect(yield* opRepo.findHeads({ branchId: main })).toEqual(["1000"]);

        const exported = yield* backups.exportBackup({
          sourceGraphDisplayName: "Dust",
          readFile: NodeTestRuntime.unexpectedFile,
        });

        expect(exported.ops).toEqual(backup.ops);
      }),
    );
  });

  it("keeps the fork point on main and merges only the approved draft head", async () => {
    await runTest(
      Effect.gen(function* () {
        const graph = yield* OpGraph.Service;
        const opRepo = yield* OpRepo.Service;
        const parents = yield* ParentRepo.Service;

        expect(yield* opRepo.findHeads({ branchId: main })).toEqual([]);
        expect(yield* opRepo.history({ heads: [] })).toEqual([]);
        const a = yield* graph.append({ op: edit("a", main), parentIds: [] });
        const b = yield* graph.append({ op: edit("b", draft), parentIds: [a.id] });
        expect(yield* parents.find(a.id)).toEqual([]);
        expect(yield* parents.find(b.id)).toEqual([a.id]);
        expect(yield* opRepo.findHeads({ branchId: main })).toEqual([a.id]);
        expect(yield* opRepo.findHeads({ branchId: draft })).toEqual([b.id]);

        const c = yield* graph.append({ op: edit("c", draft), parentIds: [b.id] });
        const d = yield* graph.append({ op: edit("d", draft), parentIds: [b.id] });
        expect(yield* opRepo.findHeads({ branchId: draft })).toEqual([c.id, d.id]);
        expect(yield* opRepo.history({ heads: [d.id, c.id, c.id] })).toEqual([
          a.id,
          b.id,
          c.id,
          d.id,
        ]);

        const mergeId = Option.getOrThrow(
          yield* graph.merge({ sourceHeads: [c.id], targetBranchId: main }),
        );

        expect(yield* opRepo.find({ filter: { tag: "merge" } }).exec).toMatchObject([
          { id: mergeId, branchId: main, recordId: null, payload: null, commitSeq: null },
        ]);
        expect(yield* parents.find(mergeId)).toEqual([a.id, c.id]);
        expect(yield* opRepo.findHeads({ branchId: main })).toEqual([mergeId]);
        expect(yield* opRepo.history({ heads: [mergeId] })).toEqual([a.id, b.id, c.id, mergeId]);
        expect(yield* opRepo.findHeads({ branchId: draft })).toEqual([c.id, d.id]);

        const targetHeads = [mergeId];
        expect(yield* graph.diff({ sourceHeads: [c.id], targetHeads })).toEqual([]);
        expect(yield* graph.diff({ sourceHeads: [c.id, d.id], targetHeads })).toEqual([d.id]);

        const e = yield* graph.edit({
          branchId: draft,
          recordId: Model.RecordId.make("another-note"),
          payload: encodeParagraph("E"),
          createdAt,
        });

        expect(yield* parents.find(e.id)).toEqual([c.id, d.id]);
        expect(yield* opRepo.findHeads({ branchId: main })).toEqual([mergeId]);
        expect(yield* opRepo.findHeads({ branchId: draft })).toEqual([e.id]);
        expect(yield* opRepo.history({ heads: [e.id] })).toEqual([a.id, b.id, c.id, d.id, e.id]);
        expect(yield* graph.diff({ sourceHeads: [e.id], targetHeads })).toEqual([d.id, e.id]);
      }),
    );
  });

  it("reports the latest main position separately from the next batch", async () => {
    await runTest(
      Effect.gen(function* () {
        const graph = yield* OpGraph.Service;
        const log = yield* OpLog.Service;
        const latest = log.getMaxLocalSeq().stream;
        expect(yield* Stream.runHead(latest)).toEqual(Option.some(0));

        const a = yield* graph.append({ op: edit("A", main), parentIds: [] });
        const x = yield* graph.append({ op: edit("X", draft), parentIds: [a.id] });
        const b = yield* graph.append({ op: edit("B", main), parentIds: [a.id] });
        yield* graph.merge({ sourceHeads: [x.id], targetBranchId: main });
        const mergeSeq = yield* log.getMaxLocalSeq().exec;
        yield* graph.append({ op: edit("Y", draft), parentIds: [x.id] });

        const first = log.streamBatchMaxLocalSeq({ afterLocalSeq: 0, limit: 2 });
        const next = log.streamBatchMaxLocalSeq({ afterLocalSeq: b.localSeq, limit: 2 });
        expect(yield* Stream.runHead(first)).toEqual(Option.some(b.localSeq));
        expect(yield* Stream.runHead(next)).toEqual(Option.some(mergeSeq));
        expect(yield* Stream.runHead(latest)).toEqual(Option.some(mergeSeq));
      }),
    );
  });

  it("materializes an approved draft on main even when its edits precede the checkpoint", async () => {
    await runTest(
      Effect.gen(function* () {
        const graph = yield* OpGraph.Service;
        const log = yield* OpLog.Service;
        const writer = yield* OpLogWriter.Service;
        const records = yield* RecordRepo.Service;
        const materializer = yield* Materializer.Service;
        const checkpoint = yield* MaterializationCheckpointRepo.Service;
        const recordId = Model.RecordId.make("note");
        const otherId = Model.RecordId.make("other");

        const a = yield* graph.append({ op: edit("A", main), parentIds: [] });
        const x = yield* graph.append({ op: edit("X", draft), parentIds: [a.id] });

        const y = yield* graph.edit({
          branchId: draft,
          recordId: otherId,
          createdAt,
          payload: encodeParagraph("Y"),
        });

        const d = yield* graph.append({ op: edit("D", main), parentIds: [a.id] });
        yield* graph.append({ op: edit("Z", draft), parentIds: [y.id] });

        yield* materializer.catchUp();
        expect(yield* checkpoint.getLastAppliedLocalSeq()).toBe(d.localSeq);
        expect((yield* records.getById(recordId)).text).not.toContain("X");
        expect(yield* records.findById(otherId)).toEqual(Option.none());

        const updates = log.streamUpdatesForRecord({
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
        yield* graph.merge({ sourceHeads: [y.id], targetBranchId: main });
        const mergeSeq = yield* log.getMaxLocalSeq().exec;
        yield* checkpoint.waitUntilAtLeast(mergeSeq);

        const note = yield* records.getById(recordId);
        expect(note.text).toContain("A");
        expect(note.text).toContain("D");
        expect(note.text).toContain("X");
        expect(note.text).not.toContain("Z");
        expect(note.lastAppliedLocalSeq).toBe(mergeSeq);
        expect(yield* records.getById(otherId)).toMatchObject({
          text: "Y",
          lastAppliedLocalSeq: mergeSeq,
        });
        expect((yield* log.allVisibleRecordOps()).map((edit) => edit.id)).toEqual([
          a.id,
          x.id,
          y.id,
          d.id,
        ]);

        const next = yield* writer.edit({
          recordId,
          createdAt,
          payload: encodeParagraph("Next"),
        });

        expect((yield* Fiber.join(incoming)).map((edit) => edit.id)).toEqual([x.id, next.id]);
      }),
    );
  });

  it("catches up a record already materialized past the global checkpoint", async () => {
    await runTest(
      Effect.gen(function* () {
        const graph = yield* OpGraph.Service;
        const log = yield* OpLog.Service;
        const records = yield* RecordRepo.Service;
        const materializer = yield* Materializer.Service;
        const recordId = Model.RecordId.make("note");

        const a = yield* graph.append({ op: edit("A", main), parentIds: [] });
        const x = yield* graph.append({ op: edit("X", draft), parentIds: [a.id] });
        const d = yield* graph.append({ op: edit("D", main), parentIds: [a.id] });
        yield* materializer.materializeRecordUpTo({ recordId, upToLocalSeq: d.localSeq });

        yield* graph.merge({ sourceHeads: [x.id], targetBranchId: main });
        yield* materializer.catchUp();

        const note = yield* records.getById(recordId);
        expect(note.text.split("").toSorted()).toEqual(["A", "D", "X"]);
        expect(note.lastAppliedLocalSeq).toBe(yield* log.getMaxLocalSeq().exec);
        const revisions = log.streamForRecord(recordId);
        const history = Option.getOrThrow(yield* Stream.runHead(revisions));
        expect(history.map((edit) => edit.id)).toEqual([a.id, x.id, d.id]);
      }),
    );
  });

  it("reveals older edits at the merge that first brings them onto a branch", async () => {
    await runTest(
      Effect.gen(function* () {
        const graph = yield* OpGraph.Service;
        const opRepo = yield* OpRepo.Service;
        const a = yield* graph.append({ op: edit("a", main), parentIds: [] });
        const b = yield* graph.append({ op: edit("b", main), parentIds: [a.id] });
        const x = yield* graph.append({ op: edit("x", draft), parentIds: [b.id] });
        const y = yield* graph.append({ op: edit("y", draft), parentIds: [x.id] });
        const d = yield* graph.append({ op: edit("d", main), parentIds: [b.id] });
        const z = yield* graph.append({ op: edit("z", draft), parentIds: [y.id] });

        yield* graph.merge({ sourceHeads: [y.id], targetBranchId: main });
        const firstMerge = yield* opRepo.getMaxLocalSeq().exec;
        yield* graph.merge({ sourceHeads: [z.id], targetBranchId: main });
        const secondMerge = yield* opRepo.getMaxLocalSeq().exec;

        // Read both checkpoints after the branch has advanced past the first merge.
        expect(
          yield* graph.visibleRecordOps({
            branchId: main,
            afterLocalSeq: d.localSeq,
            upToLocalSeq: firstMerge,
          }),
        ).toEqual([x, y]);
        expect(
          yield* graph.visibleRecordOps({
            branchId: main,
            afterLocalSeq: firstMerge,
            upToLocalSeq: secondMerge,
          }),
        ).toEqual([z]);
        expect(
          yield* graph.visibleRecordOps({
            branchId: main,
            afterLocalSeq: 0,
            upToLocalSeq: firstMerge,
          }),
        ).toEqual([a, b, x, y, d]);
        expect(
          yield* graph.visibleRecordOps({
            branchId: draft,
            afterLocalSeq: 0,
            upToLocalSeq: x.localSeq,
          }),
        ).toEqual([a, b, x]);
        expect(
          yield* graph.visibleRecordOps({
            branchId: draft,
            afterLocalSeq: z.localSeq,
            upToLocalSeq: secondMerge,
          }),
        ).toEqual([]);
      }),
    );
  });

  it("links local edits to all main heads, including concurrent edits", async () => {
    await runTest(
      Effect.gen(function* () {
        const writer = yield* OpLogWriter.Service;
        const opRepo = yield* OpRepo.Service;
        const parents = yield* ParentRepo.Service;

        const note = {
          recordId: Model.RecordId.make("note"),
          payload: encodeParagraph("Note"),
          createdAt,
        };

        const first = yield* writer.edit(note);
        expect(yield* parents.find(first.id)).toEqual([]);
        const second = yield* writer.edit({ ...note, id: OplogTables.OpId.make("local") });
        yield* opRepo.markCommitted({ opId: second.id, commitSeq: 1 });
        expect(yield* parents.find(OplogTables.OpId.make("local"))).toEqual([first.id]);

        const graph = yield* OpGraph.Service;
        yield* graph.append({ op: edit("remote", main), parentIds: [] });

        const next = yield* writer.edit({ ...note, recordId: Model.RecordId.make("other") });
        expect(yield* parents.find(next.id)).toEqual(["local", "remote"]);
        expect(yield* opRepo.findHeads({ branchId: main })).toEqual([next.id]);
      }),
    );
  });

  it("merges the reviewed source into all current target heads exactly once", async () => {
    await runTest(
      Effect.gen(function* () {
        const graph = yield* OpGraph.Service;
        const opRepo = yield* OpRepo.Service;
        const parents = yield* ParentRepo.Service;
        const a = yield* graph.append({ op: edit("a", main), parentIds: [] });
        const b = yield* graph.append({ op: edit("b", draft), parentIds: [a.id] });
        const reviewed = yield* opRepo.findHeads({ branchId: draft });

        const c = yield* graph.append({ op: edit("c", main), parentIds: [a.id] });
        const d = yield* graph.append({ op: edit("d", main), parentIds: [a.id] });
        const e = yield* graph.append({ op: edit("e", draft), parentIds: [b.id] });

        const mergeId = Option.getOrThrow(
          yield* graph.merge({ sourceHeads: reviewed, targetBranchId: main }),
        );

        expect(yield* parents.find(mergeId)).toEqual([b.id, c.id, d.id]);
        expect(
          yield* graph.visibleRecordOps({
            branchId: main,
            afterLocalSeq: d.localSeq,
            upToLocalSeq: yield* opRepo.getMaxLocalSeq().exec,
          }),
        ).toEqual([b]);
        expect(yield* graph.diff({ sourceHeads: [e.id], targetHeads: [mergeId] })).toEqual([e.id]);
        expect(yield* graph.merge({ sourceHeads: reviewed, targetBranchId: main })).toEqual(
          Option.none(),
        );
        expect(yield* opRepo.findHeads({ branchId: main })).toEqual([mergeId]);
      }),
    );
  });

  it("merges multiple approved heads into a new branch without duplicate parents", async () => {
    await runTest(
      Effect.gen(function* () {
        const graph = yield* OpGraph.Service;
        const opRepo = yield* OpRepo.Service;
        const parents = yield* ParentRepo.Service;
        const a = yield* graph.append({ op: edit("a", main), parentIds: [] });
        const b = yield* graph.append({ op: edit("b", main), parentIds: [] });

        expect(yield* graph.merge({ sourceHeads: [], targetBranchId: draft })).toEqual(
          Option.none(),
        );

        const mergeId = Option.getOrThrow(
          yield* graph.merge({ sourceHeads: [b.id, a.id, b.id], targetBranchId: draft }),
        );

        expect(yield* parents.find(mergeId)).toEqual([a.id, b.id]);
        expect(yield* opRepo.findHeads({ branchId: draft })).toEqual([mergeId]);
        expect(yield* opRepo.findHeads({ branchId: main })).toEqual([a.id, b.id]);
      }),
    );
  });

  it("rolls back a merge if an approved head is missing", async () => {
    await runTest(
      Effect.gen(function* () {
        const graph = yield* OpGraph.Service;
        const opRepo = yield* OpRepo.Service;
        const a = yield* graph.append({ op: edit("a", main), parentIds: [] });
        const b = yield* graph.append({ op: edit("b", draft), parentIds: [a.id] });
        const missing = OplogTables.OpId.make("missing");

        const error = yield* Effect.flip(
          graph.merge({ sourceHeads: [b.id, missing], targetBranchId: main }),
        );

        expect(error).toBeInstanceOf(ParentRepo.InvalidParentsError);
        expect(yield* opRepo.findHeads({ branchId: main })).toEqual([a.id]);
        expect(yield* opRepo.find({ filter: { tag: "merge" } }).exec).toEqual([]);
      }),
    );
  });

  it("diffs the selected heads even after the source branch advances", async () => {
    await runTest(
      Effect.gen(function* () {
        const graph = yield* OpGraph.Service;
        const a = yield* graph.append({ op: edit("a", main), parentIds: [] });
        const b = yield* graph.append({ op: edit("b", draft), parentIds: [a.id] });
        const c = yield* graph.append({ op: edit("c", main), parentIds: [a.id] });
        const d = yield* graph.append({ op: edit("d", draft), parentIds: [b.id] });

        expect(yield* graph.diff({ sourceHeads: [b.id], targetHeads: [c.id] })).toEqual([b.id]);
        expect(yield* graph.diff({ sourceHeads: [c.id], targetHeads: [b.id] })).toEqual([c.id]);
        expect(yield* graph.diff({ sourceHeads: [], targetHeads: [c.id] })).toEqual([]);
        expect(yield* graph.diff({ sourceHeads: [d.id], targetHeads: [] })).toEqual([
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
        const graph = yield* OpGraph.Service;
        const opRepo = yield* OpRepo.Service;
        const a = yield* graph.append({ op: edit("a", main), parentIds: [] });
        const missing = OplogTables.OpId.make("missing");

        const error = yield* Effect.flip(opRepo.history({ heads: [a.id, missing] }));
        expect(error).toBeInstanceOf(DB.NotFoundError);
      }),
    );
  });

  it("rolls back the operation and its links if any parent is invalid", async () => {
    await runTest(
      Effect.gen(function* () {
        const graph = yield* OpGraph.Service;
        const opRepo = yield* OpRepo.Service;
        const parents = yield* ParentRepo.Service;
        const a = yield* graph.append({ op: edit("a", main), parentIds: [] });
        const b = edit("b", main);

        for (const invalid of [OplogTables.OpId.make("missing"), b.id]) {
          const error = yield* Effect.flip(graph.append({ op: b, parentIds: [a.id, invalid] }));

          expect(error).toBeInstanceOf(ParentRepo.InvalidParentsError);
          expect(yield* parents.find(b.id)).toEqual([]);
          expect(yield* opRepo.findHeads({ branchId: main })).toEqual([a.id]);
        }

        yield* graph.append({ op: b, parentIds: [a.id] });
        const cycle = yield* Effect.flip(parents.insert({ opId: a.id, parentIds: [b.id] }));
        expect(cycle).toBeInstanceOf(ParentRepo.InvalidParentsError);
        expect(yield* opRepo.findHeads({ branchId: main })).toEqual([b.id]);
      }),
    );
  });

  it("can join more heads than fit in one SQLite batch", async () => {
    await runTest(
      Effect.gen(function* () {
        const graph = yield* OpGraph.Service;
        const opRepo = yield* OpRepo.Service;
        const parents = yield* ParentRepo.Service;
        const root = edit("root", main);

        const roots = Array.makeBy(1_000, (i) => ({
          ...root,
          id: OplogTables.OpId.make(`root-${i}`),
        }));

        yield* opRepo.insertMany(roots);
        const heads = yield* opRepo.findHeads({ branchId: main });
        expect(heads).toHaveLength(roots.length);
        expect(yield* opRepo.history({ heads })).toEqual(roots.map((op) => op.id));

        const visible = yield* graph.visibleRecordOps({
          branchId: main,
          afterLocalSeq: 0,
          upToLocalSeq: yield* opRepo.getMaxLocalSeq().exec,
        });

        expect(visible.map((op) => op.id)).toEqual(roots.map((op) => op.id));

        const next = edit("next", main);
        const missing = OplogTables.OpId.make("missing");

        const error = yield* Effect.flip(
          graph.append({ op: next, parentIds: [...heads, missing] }),
        );

        expect(error).toBeInstanceOf(ParentRepo.InvalidParentsError);
        expect(yield* parents.find(next.id)).toEqual([]);

        yield* graph.append({ op: next, parentIds: heads });
        expect(yield* parents.find(next.id)).toEqual(heads);
        expect(yield* opRepo.findHeads({ branchId: main })).toEqual([next.id]);
      }),
    );
  });

  function edit(id: string, branchId: OplogTables.BranchId): OpRepo.Insert {
    return OplogTables.NewEdit.make({
      id: OplogTables.OpId.make(id),
      branchId,
      recordId: Model.RecordId.make("note"),
      payload: encodeParagraph(id),
      createdAt,
    });
  }
});

describe("oplog/projection split and buffered OpLog", () => {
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

  it("advances the main cursor past merges without exposing unrelated edits", async () => {
    await runTest(
      Effect.gen(function* () {
        const log = yield* OpLog.Service;
        const writer = yield* OpLogWriter.Service;
        const db = yield* OplogDB.Service;
        const opRepo = yield* OpRepo.Service;
        const createdAt = DateTime.makeUnsafe("2026-05-01T10:00:00.000Z");
        const recordId = Model.RecordId.make("note");

        const edit = yield* writer.edit({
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

        const mergeSeq = yield* log.getMaxLocalSeq().exec;
        expect(mergeSeq).toBe(edit.localSeq + 2);
        yield* materializer.catchUp();
        expect(yield* checkpoint.getLastAppliedLocalSeq()).toBe(mergeSeq);
        expect(yield* log.allVisibleRecordOps(recordId)).toEqual([edit]);
        expect(yield* log.allVisibleRecordOps()).toEqual([edit]);
        expect(yield* opRepo.countPending()).toBe(3);

        const mainEdits = { branchId: OpGraph.mainBranchId, tag: "edit" } as const;
        expect(yield* opRepo.countPending(mainEdits)).toBe(1);

        for (const id of ["draft-edit", "merge"]) {
          const opId = OplogTables.OpId.make(id);
          expect(yield* opRepo.find({ filter: { ...mainEdits, opId } }).exec).toEqual([]);

          const error = yield* Effect.flip(
            opRepo.markCommitted({ ...mainEdits, opId, commitSeq: 1 }),
          );

          expect(error).toBeInstanceOf(DB.NotFoundError);
          expect(yield* opRepo.getLastCommitSeq()).toBe(0);
        }
      }),
    );
  });

  it("applies oplog filters before limiting reads and streams", async () => {
    await runTest(
      Effect.gen(function* () {
        const writer = yield* OpLogWriter.Service;
        const opRepo = yield* OpRepo.Service;

        const edit = {
          recordId: Model.RecordId.make("note"),
          createdAt: DateTime.makeUnsafe("2026-05-01T10:00:00.000Z"),
          payload: encodeParagraph("Note"),
        };

        const first = yield* writer.edit(edit);
        const second = yield* writer.edit(edit);
        yield* opRepo.markCommitted({ opId: second.id, commitSeq: 1 });
        const third = yield* writer.edit(edit);
        yield* opRepo.markCommitted({ opId: third.id, commitSeq: 2 });

        expect(yield* opRepo.find({ filter: { pending: true }, limit: 10 }).exec).toEqual([first]);
        expect(yield* opRepo.find({ filter: { upToLocalSeq: 0 } }).exec).toEqual([]);
        const range = { afterLocalSeq: first.localSeq, upToLocalSeq: second.localSeq };
        expect(yield* opRepo.find({ filter: range }).exec).toMatchObject([{ id: second.id }]);

        const committed = opRepo.find({ filter: { pending: false }, limit: 1 });
        const rows = yield* committed.exec;
        expect(rows).toMatchObject([{ id: second.id }]);
        expect(Option.getOrThrow(yield* Stream.runHead(committed.stream))).toEqual(rows);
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
          "file_sync_checkpoint",
          "materialization_checkpoint",
          "props",
          "records",
          "rule_expects",
        ]);
      }),
    );
  });

  it("reads client access and skips clients with malformed filters", async () => {
    await runTest(
      Effect.gen(function* () {
        const attrs = yield* Attrs.Service;
        const writer = yield* OpLogWriter.Service;
        const materializer = yield* Materializer.Service;
        const clients = yield* ClientRecordRepo.Service;
        const id = Model.RecordId.make("alpha");
        const key = new Uint8Array(32).fill(1);

        const client = yield* Effect.acquireRelease(Effect.sync(RecordDoc.make), (client) => {
          return Effect.sync(() => client.doc.destroy());
        });

        const save = Effect.gen(function* () {
          yield* writer.edit({
            recordId: id,
            createdAt: yield* DateTime.now,
            payload: Y.encodeStateAsUpdate(client.doc),
          });
          yield* materializer.catchUp();
        });

        yield* attrs.initializeClient({ doc: client.doc, key });
        yield* save;
        expect(yield* clients.listActive()).toEqual([{ id, key, access: [] }]);

        const access = [Model.makeTargetFilterExpr.cmp({ val: ["_tag", "=", "note"] })];
        yield* attrs.setClientAccess({ doc: client.doc, access });
        yield* save;
        expect(yield* clients.listActive()).toEqual([{ id, key, access }]);

        client.doc.getMap("attrs").set("client_access", "invalid");
        yield* save;
        expect(yield* clients.listActive()).toEqual([]);
        expect(ClientBranch.branchIdFor(id)).toBe("client:alpha");
      }).pipe(Effect.provide(ClientRecordRepo.Service.layer)),
    );
  });

  it("reads live main without pending edits and rejects writes even with a main writer present", async () => {
    await runTest(
      Effect.gen(function* () {
        const branches = yield* ClientBranch.Service;
        const clientId = Model.RecordId.make("alpha");
        const materializer = yield* Materializer.Service;
        const api = yield* ExecuteApi.makeMainApi();

        const run = (source: string) => {
          return ExecuteScript.run(source, "agent", api, NodeTestRuntime.unexpectedDownload);
        };

        yield* runDraftScript(
          yield* branches.fork(clientId),
          'await api.createRecord({ _tag: "note", id: "42" }, [{ kind: "body.append", markdown: "Pending" }]);',
        );
        yield* Effect.forkScoped(materializer.start());
        const list = "return (await api.list()).map(record => record.id)";
        expect(yield* run(list)).toEqual([]);
        expect(yield* run("return (await api.listProps()).length")).toBeGreaterThan(0);

        const review = Option.getOrThrow((yield* branches.preview(clientId)).review);
        yield* review.merge();
        expect(yield* run(list)).toEqual(["42"]);

        const restricted = yield* ExecuteApi.makeMainApi([
          Model.makeTargetFilterExpr.cmp({ val: ["_tag", "=", "prop"] }),
        ]);

        expect(yield* restricted.list()).toEqual([]);
        expect(yield* run(list)).toEqual(["42"]);

        const create = yield* Effect.flip(run('await api.createRecord({ _tag: "note" }, [])'));

        const edit = yield* Effect.flip(
          run('await api.editRecord("42", [{ kind: "body.append", markdown: "Edit" }])'),
        );

        expect(create.message).toContain("This branch is read-only.");
        expect(edit.message).toContain("This branch is read-only.");
      }),
    );
  });

  it("previews main plus client edits and merges only the reviewed heads", async () => {
    await runTest(
      Effect.gen(function* () {
        const branches = yield* ClientBranch.Service;
        const writer = yield* OpLogWriter.Service;
        const clientId = Model.RecordId.make("alpha");
        const recordId = Model.RecordId.make("existing");
        const createdAt = yield* DateTime.now;
        const pending = branches.streamPending();

        yield* writer.edit({ recordId, createdAt, payload: encodeParagraph("Original") });
        yield* runDraftScript(
          yield* branches.fork(clientId),
          `
          await api.editRecord("existing", [{ kind: "body.append", markdown: "Addition" }]);
          await api.createRecord({ _tag: "note", id: "42" }, [{ kind: "body.append", markdown: "New" }]);
        `,
        );

        expect(yield* Stream.runHead(pending)).toEqual(Option.some([clientId]));
        const preview = yield* branches.preview(clientId);
        expect(yield* Stream.runHead(preview.dirty)).toEqual(Option.some(false));
        const review = Option.getOrThrow(preview.review);
        expect(review.changes.map((change) => change.recordId)).toEqual([recordId, "42"]);
        const edited = Array.getUnsafe(review.changes, 0);
        expect(edited.before?.doc.textContent).toBe("Original");
        expect(edited.after.doc.textContent).toContain("Addition");
        const created = Array.getUnsafe(review.changes, 1);
        expect(created.before).toBeNull();
        expect(created.after.doc.textContent).toBe("New");

        yield* runDraftScript(
          yield* branches.fork(clientId),
          `
          await api.editRecord("42", [{ kind: "body.append", markdown: "Later" }]);
        `,
        );
        expect(yield* Stream.runHead(preview.dirty)).toEqual(Option.some(true));
        expect(yield* review.merge()).toEqual(ClientBranch.MergeResult.Merged());
        const updated = yield* branches.preview(clientId);
        expect(yield* Stream.runHead(updated.dirty)).toEqual(Option.some(false));
        const next = Option.getOrThrow(updated.review);
        expect(next.changes).toHaveLength(1);
        const later = Array.getUnsafe(next.changes, 0);
        expect(later.before?.doc.textContent).toBe("New");
        expect(later.after.doc.textContent).toContain("Later");

        yield* writer.edit({
          recordId: Model.RecordId.make("other"),
          createdAt,
          payload: encodeParagraph("Other"),
        });
        expect(yield* Stream.runHead(updated.dirty)).toEqual(Option.some(true));
        expect(yield* next.merge()).toEqual(ClientBranch.MergeResult.Stale());
        const refreshed = Option.getOrThrow((yield* branches.preview(clientId)).review);
        expect(yield* refreshed.merge()).toEqual(ClientBranch.MergeResult.Merged());
        expect((yield* branches.preview(clientId)).review).toEqual(Option.none());
        expect(yield* Stream.runHead(pending)).toEqual(Option.some([]));
      }),
    );
  });

  it("replays the reviewed draft on frozen main without a writer", async () => {
    await runTest(
      Effect.gen(function* () {
        const branches = yield* ClientBranch.Service;
        const graph = yield* OpGraph.Service;
        const log = yield* OpLog.Service;
        const writer = yield* OpLogWriter.Service;
        const clientId = Model.RecordId.make("alpha");
        const branchId = ClientBranch.branchIdFor(clientId);
        const createdAt = yield* DateTime.now;
        const recordId = Model.RecordId.make("linked");
        const mainId = Model.RecordId.make("existing");

        yield* graph.edit({ branchId, recordId, createdAt, payload: encodeParagraph("Draft") });
        yield* writer.edit({ recordId: mainId, createdAt, payload: encodeParagraph("Main") });
        const preview = yield* branches.preview(clientId);
        const review = Option.getOrThrow(preview.review);

        // Both branches advance before the preview runtime opens.
        yield* graph.edit({ branchId, recordId, createdAt, payload: encodeParagraph("Later") });
        yield* writer.edit({ recordId: mainId, createdAt, payload: encodeParagraph("Later") });

        const services = yield* Layer.build(draftLayer(review));
        yield* Effect.gen(function* () {
          const log = yield* OpLog.Service;
          const records = yield* RecordRepo.Service;
          const materializer = yield* Materializer.Service;
          yield* materializer.catchUp();

          expect((yield* records.getById(mainId)).text).toBe("Main");
          expect((yield* records.getById(recordId)).text).toBe("Draft");
          expect(yield* OpLogWriter.isWritable).toBe(false);
          expect(yield* Effect.flip(OpLogWriter.require)).toBeInstanceOf(OpLogWriter.ReadOnlyError);
          expect(yield* log.allVisibleRecordOps()).toHaveLength(2);
        }).pipe(Effect.setContext(services));

        expect(yield* log.allVisibleRecordOps(recordId)).toEqual([]);
        expect(yield* Stream.runHead(preview.dirty)).toEqual(Option.some(true));
      }),
    );
  });

  it("refreshes an empty preview only when that client publishes new work", async () => {
    await runTest(
      Effect.gen(function* () {
        const branches = yield* ClientBranch.Service;
        const writer = yield* OpLogWriter.Service;
        const clientId = Model.RecordId.make("alpha");
        const preview = yield* branches.preview(clientId);

        yield* writer.edit({
          recordId: Model.RecordId.make("note"),
          createdAt: yield* DateTime.now,
          payload: encodeParagraph("Main"),
        });
        yield* runDraftScript(
          yield* branches.fork(Model.RecordId.make("beta")),
          `
          await api.editRecord("note", [{ kind: "body.append", markdown: "Other client" }]);
        `,
        );
        expect(yield* Stream.runHead(preview.dirty)).toEqual(Option.some(false));

        const changes = yield* preview.dirty.pipe(
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped,
        );

        yield* Effect.yieldNow;
        yield* runDraftScript(
          yield* branches.fork(clientId),
          `
          await api.editRecord("note", [{ kind: "body.append", markdown: "New work" }]);
        `,
        );
        expect(yield* Fiber.join(changes)).toEqual([false, true]);
      }),
    );
  });

  it("shows a property-only edit against the latest main without changing main", async () => {
    await runTest(
      Effect.gen(function* () {
        const branches = yield* ClientBranch.Service;
        const log = yield* OpLog.Service;
        const writer = yield* OpLogWriter.Service;
        const clientId = Model.RecordId.make("alpha");
        const recordId = Model.RecordId.make("garden");
        const createdAt = DateTime.makeUnsafe("2026-05-01T10:00:00.000Z");

        yield* writer.edit({ recordId, createdAt, payload: encodeParagraph("Garden") });
        yield* runDraftScript(
          yield* branches.fork(clientId),
          `
          await api.editRecord("garden", [
            { kind: "prop.set", propId: "builtin:date", value: { _tag: "date", val: "2027-03-01" } }
          ]);
        `,
        );

        const latest = yield* writer.edit({
          recordId,
          createdAt,
          payload: encodeParagraph("Spring"),
        });

        const review = Option.getOrThrow((yield* branches.preview(clientId)).review);
        const change = Array.getUnsafe(review.changes, 0);
        expect(change.before?.doc.textContent).toContain("Spring");
        expect(change.after.doc.textContent).toBe(change.before?.doc.textContent);
        expect(change.before?.date).not.toBe("2027-03-01");
        expect(change.after.date).toBe("2027-03-01");
        expect(yield* log.getMaxLocalSeq().exec).toBe(latest.localSeq);
      }),
    );
  });

  it("publishes only to the client branch using the heads seen at fork time", async () => {
    await runTest(
      Effect.gen(function* () {
        const log = yield* OpLog.Service;
        const writer = yield* OpLogWriter.Service;
        const branches = yield* ClientBranch.Service;
        const opRepo = yield* OpRepo.Service;
        const parents = yield* ParentRepo.Service;
        const clientId = Model.RecordId.make("alpha");
        const branchId = ClientBranch.branchIdFor(clientId);
        const createdAt = DateTime.makeUnsafe("2026-05-01T10:00:00.000Z");

        const existingId = Model.RecordId.make("existing");

        const original = yield* writer.edit({
          recordId: existingId,
          payload: encodeParagraph("Existing note"),
          createdAt,
        });

        const baseLocalSeq = yield* log.getMaxLocalSeq().exec;
        const draft = yield* branches.fork(clientId);

        // Concurrent write to oplog after fork must stay invisible to the branch snapshot.
        const concurrentId = Model.RecordId.make("concurrent");

        yield* writer.edit({
          recordId: concurrentId,
          payload: encodeParagraph("Concurrent note"),
          createdAt: DateTime.add(createdAt, { minutes: 1 }),
        });

        yield* Effect.gen(function* () {
          const api: ExecuteApi.HostApi = yield* ExecuteApi.makeApi();
          const beforeList = yield* api.list();
          expect(beforeList.map((item) => item.id)).toEqual([existingId]);

          const noteInit = Api.CreateInit.members[0].make({});

          const createdId = yield* api.createRecord(noteInit, [
            { kind: "body.append", markdown: "Draft body" },
          ]);

          yield* api.editRecord(existingId, [{ kind: "body.append", markdown: "\nUpdated" }]);

          const afterList = yield* api.list();
          expect(afterList.map((item) => item.id).toSorted()).toEqual(
            [createdId, existingId].toSorted(),
          );
          expect(afterList.find((item) => item.id === existingId)?.markdown).toContain("Updated");
        }).pipe(Effect.provide(draftLayer(draft)));

        // Nothing from the buffered script has touched OplogDB yet.
        expect(yield* log.getMaxLocalSeq().exec).toBe(baseLocalSeq + 1);
        expect(yield* opRepo.findHeads({ branchId })).toEqual([]);
        const pending = yield* draft.preparePublish([]);
        yield* pending.publish;

        const writes = yield* opRepo.find({ filter: { branchId } }).exec;
        expect(writes).toHaveLength(2);
        const first = Array.getUnsafe(writes, 0);
        const second = Array.getUnsafe(writes, 1);
        expect(yield* parents.find(first.id)).toEqual([original.id]);
        expect(yield* parents.find(second.id)).toEqual([first.id]);
        expect(yield* log.getMaxLocalSeq().exec).toBe(baseLocalSeq + 1);
      }),
    );
  });

  it("cannot turn a hidden draft note into an accessible page by ID", async () => {
    await runTest(
      Effect.gen(function* () {
        const branches = yield* ClientBranch.Service;
        const repo = yield* OpRepo.Service;
        const clientId = Model.RecordId.make("scoped");
        const branchId = ClientBranch.branchIdFor(clientId);
        const first = yield* branches.fork(clientId);
        yield* runDraftScript(first, 'await api.createRecord({ _tag: "note", id: "hidden" });');
        const heads = yield* repo.findHeads({ branchId });

        const draft = yield* branches.fork(clientId);
        const access = [Model.makeTargetFilterExpr.cmp({ val: ["title", "exists", true] })];

        const denied = yield* Effect.flip(
          runDraftScript(
            draft,
            'try { await api.editRecord("hidden", [{ kind: "body.append", markdown: "# Now visible" }]); } catch {}',
            access,
          ),
        );

        expect(denied).toMatchObject({
          message: expect.stringContaining("Record not found: hidden"),
        });
        expect(yield* repo.findHeads({ branchId })).toEqual(heads);
      }),
    );
  });

  it("discards the whole run even if the script catches a denied write", async () => {
    await runTest(
      Effect.gen(function* () {
        const branches = yield* ClientBranch.Service;
        const repo = yield* OpRepo.Service;
        const clientId = Model.RecordId.make("scoped");
        const branchId = ClientBranch.branchIdFor(clientId);
        const access = [Model.makeTargetFilterExpr.cmp({ val: ["title", "exists", true] })];

        for (const deniedWrite of [
          'await api.createRecord({ _tag: "note", id: "blank" });',
          'await api.editRecord("page", [{ kind: "body.replace", text: "# Allowed", with: "No heading" }]);',
          'await api.editRecord("page", [{ kind: "body.append", markdown: "[Link](manotes://record/missing)" }]);',
        ]) {
          const draft = yield* branches.fork(clientId);

          const denied = yield* Effect.flip(
            runDraftScript(
              draft,
              `
            await api.createRecord({ _tag: "note", id: "page" }, [
              { kind: "body.append", markdown: "# Allowed" },
            ]);
            try { ${deniedWrite} } catch {}
          `,
              access,
            ),
          );

          expect(denied).toBeInstanceOf(ExecuteScript.ScriptExecutionError);
          expect(denied).toMatchObject({
            message: expect.stringContaining("outside client access"),
          });
          expect(yield* repo.findHeads({ branchId })).toEqual([]);
        }
      }),
    );
  });

  it("discards earlier writes when the script catches a duplicate ID or invalid arguments", async () => {
    await runTest(
      Effect.gen(function* () {
        const branches = yield* ClientBranch.Service;
        const repo = yield* OpRepo.Service;
        const clientId = Model.RecordId.make("duplicate");
        const branchId = ClientBranch.branchIdFor(clientId);

        for (const call of [
          "api.createRecord(note)",
          "api.createRecord(null)",
          'api.editRecord("", [])',
        ]) {
          const draft = yield* branches.fork(clientId);

          const failure = yield* Effect.flip(
            runDraftScript(
              draft,
              `
            const note = { _tag: "note", id: "page" };
            await api.createRecord(note, [{ kind: "body.append", markdown: "# First" }]);
            try { await ${call}; } catch {}
          `,
            ),
          );

          expect(failure).toBeInstanceOf(ExecuteScript.ScriptExecutionError);
          expect(yield* repo.findHeads({ branchId })).toEqual([]);
        }
      }),
    );
  });

  it("does not replay a caught materialization failure when publishing the draft", async () => {
    await runTest(
      Effect.gen(function* () {
        const branches = yield* ClientBranch.Service;
        const repo = yield* OpRepo.Service;
        const clientId = Model.RecordId.make("failed-write");
        const branchId = ClientBranch.branchIdFor(clientId);
        const draft = yield* branches.fork(clientId);
        const access = [Model.makeTargetFilterExpr.cmp({ val: ["title", "exists", true] })];

        const attempt = Effect.gen(function* () {
          const materializer = yield* Materializer.Service;

          // Only the host call fails. The real materializer can replay the
          // buffered write during preparePublish if the run incorrectly succeeds.
          const api = yield* ExecuteApi.makeApi(access).pipe(
            Effect.provideService(Materializer.Service, {
              ...materializer,
              materializeRecordUpTo: (input) => {
                if (input.recordId === "second" && input.upToLocalSeq === 2) {
                  return Effect.fail(new DB.NotFoundError());
                }

                return materializer.materializeRecordUpTo(input);
              },
            }),
          );

          const source = `
            const body = [{ kind: "body.append", markdown: "# Visible" }];
            await api.createRecord({ _tag: "note", id: "first" }, body);
            try {
              await api.createRecord({ _tag: "note", id: "second" }, body);
            } catch {}
          `;

          yield* ExecuteScript.run(source, "agent", api, NodeTestRuntime.unexpectedDownload);
          const pending = yield* draft.preparePublish(access);
          yield* pending.publish;
        }).pipe(Effect.provide(draftLayer(draft)));

        const failure = yield* Effect.flip(attempt);
        expect(failure).toBeInstanceOf(ExecuteScript.ScriptExecutionError);
        expect(yield* repo.findHeads({ branchId })).toEqual([]);
      }),
    );
  });

  it("discards earlier writes when the script ends during a denied edit's rollback", async () => {
    await runTest(
      Effect.gen(function* () {
        const branches = yield* ClientBranch.Service;
        const repo = yield* OpRepo.Service;
        const clientId = Model.RecordId.make("interrupted");
        const branchId = ClientBranch.branchIdFor(clientId);
        const draft = yield* branches.fork(clientId);
        const access = [Model.makeTargetFilterExpr.cmp({ val: ["title", "exists", true] })];

        const attempt = Effect.gen(function* () {
          const rollingBack = yield* Deferred.make<void>();
          const db = yield* DB.Service;

          // Hold the failed transaction open until Psychoscript interrupts the call.
          const api = yield* ExecuteApi.makeApi(access).pipe(
            Effect.provideService(DB.Service, {
              ...db,
              transaction: (effect) => {
                const delayRollback = Effect.andThen(
                  Deferred.succeed(rollingBack, undefined),
                  Effect.never,
                );

                return db.transaction(effect.pipe(Effect.tapError(() => delayRollback)));
              },
            }),
          );

          const source = `
            await api.createRecord({ _tag: "note", id: "page" }, [
              { kind: "body.append", markdown: "# Allowed" },
            ]);
            api.editRecord("page", [{ kind: "body.append", markdown: "[Link](manotes://record/missing)" }]);
            await api.listProps();
          `;

          yield* ExecuteScript.run(
            source,
            "agent",
            {
              ...api,
              listProps: () => Deferred.await(rollingBack).pipe(Effect.as([])),
            },
            NodeTestRuntime.unexpectedDownload,
          );
          const pending = yield* draft.preparePublish(access);
          yield* pending.publish;
        }).pipe(Effect.provide(draftLayer(draft)));

        const failure = yield* Effect.flip(attempt);
        expect(yield* repo.findHeads({ branchId })).toEqual([]);
        expect(failure).toBeInstanceOf(ExecuteScript.ScriptExecutionError);
        expect(failure).toMatchObject({ message: expect.stringContaining("write interrupted") });
      }),
    );
  });

  it("rechecks an earlier edit when removing a link hides its target", async () => {
    await runTest(
      Effect.gen(function* () {
        const branches = yield* ClientBranch.Service;
        const clientId = Model.RecordId.make("linked");
        const first = yield* branches.fork(clientId);
        yield* runDraftScript(
          first,
          `
          await api.createRecord({ _tag: "note", id: "target" });
          await api.createRecord({ _tag: "note", id: "source" }, [
            { kind: "body.append", markdown: "[Target](manotes://record/target)" },
          ]);
        `,
        );
        const source = Model.RecordId.make("source");
        const expr = Model.makeTargetFilterExpr;

        const access = [
          expr.or({
            val: [
              expr.cmp({ val: ["id", "=", source] }),
              expr.cmp({ val: [["link", "<-", source], "exists", true] }),
            ],
          }),
        ];

        const draft = yield* branches.fork(clientId);

        const denied = yield* Effect.flip(
          runDraftScript(
            draft,
            `
          await api.editRecord("target", [{ kind: "body.append", markdown: "Visible" }]);
          const source = (await api.list()).find(r => r.id === "source");
          await api.editRecord("source", [{ kind: "body.replace", text: source.markdown.trim(), with: "Link removed" }]);
        `,
            access,
          ),
        );

        expect(denied).toBeInstanceOf(ClientBranch.WriteAccessDenied);
      }),
    );
  });

  it("checks pending uploads even before the draft has materialized them", async () => {
    await runTest(
      Effect.gen(function* () {
        const branches = yield* ClientBranch.Service;
        const draft = yield* branches.fork(Model.RecordId.make("upload-client"));
        const access = [Model.makeTargetFilterExpr.cmp({ val: ["title", "exists", true] })];

        yield* Effect.gen(function* () {
          const writer = yield* OpLogWriter.Service;
          yield* writer.upload({
            recordId: Model.RecordId.make("upload"),
            payload: encodeParagraph("No heading"),
            createdAt: yield* DateTime.now,
          });

          const matching = [
            Model.makeTargetFilterExpr.cmp({ val: ["body", "contains", "No heading"] }),
          ];

          const pending = yield* draft.preparePublish(matching);
          expect(pending.writes).toHaveLength(1);

          const denied = yield* Effect.flip(draft.preparePublish(access));
          expect(denied).toBeInstanceOf(ClientBranch.WriteAccessDenied);
        }).pipe(Effect.provide(draftLayer(draft)));
      }),
    );
  });

  it("reopens a client's draft on newer main without republishing old or discarded edits", async () => {
    await runTest(
      Effect.gen(function* () {
        const branches = yield* ClientBranch.Service;
        const log = yield* OpLog.Service;
        const writer = yield* OpLogWriter.Service;
        const opRepo = yield* OpRepo.Service;
        const parents = yield* ParentRepo.Service;
        const graph = yield* OpGraph.Service;
        const clientId = Model.RecordId.make("alpha");
        const branchId = ClientBranch.branchIdFor(clientId);
        const recordId = Model.RecordId.make("note");
        const createdAt = yield* DateTime.now;

        const first = yield* branches.fork(clientId);
        yield* runDraftScript(
          first,
          `
          await api.createRecord({ _tag: "note", id: "note" }, [
            { kind: "body.append", markdown: "Draft" },
          ]);
        `,
        );
        expect(yield* log.allVisibleRecordOps()).toEqual([]);
        const firstHeads = yield* opRepo.findHeads({ branchId });
        expect(firstHeads).toHaveLength(1);

        const d = yield* writer.edit({ recordId, createdAt, payload: encodeParagraph("Main") });
        const other = yield* branches.fork(Model.RecordId.make("beta"));
        const otherMarkdown = yield* readDraft(other);
        expect(otherMarkdown).toContain("Main");
        expect(otherMarkdown).not.toContain("Draft");

        const discarded = yield* branches.fork(clientId);

        const failure = yield* Effect.flip(
          runDraftScript(
            discarded,
            `
          await api.editRecord("note", [{ kind: "body.append", markdown: "Discarded" }]);
          throw new Error("cancel changes");
        `,
          ),
        );

        expect(failure).toMatchObject({ message: expect.stringContaining("cancel changes") });
        expect(yield* opRepo.findHeads({ branchId })).toEqual(firstHeads);

        const second = yield* branches.fork(clientId);
        const markdown = yield* readDraft(second);
        expect(markdown).toContain("Draft");
        expect(markdown).toContain("Main");
        expect(markdown).not.toContain("Discarded");

        yield* runDraftScript(
          second,
          `
          await api.editRecord("note", [{ kind: "body.replace", text: "Draft", with: "Next" }]);
        `,
        );
        const writes = yield* opRepo.find({ filter: { branchId } }).exec;
        expect(writes).toHaveLength(2);
        const secondId = Array.getUnsafe(writes, 1).id;
        expect(yield* parents.find(secondId)).toEqual(Array.append(firstHeads, d.id).toSorted());

        yield* graph.merge({ sourceHeads: [secondId], targetBranchId: OpGraph.mainBranchId });
        const merged = yield* branches.fork(clientId);
        const mergedLog = yield* Effect.service(OpLog.Service).pipe(Effect.provide(merged.layer));
        expect(yield* mergedLog.getMaxLocalSeq().exec).toBe(yield* log.getMaxLocalSeq().exec);
        const mergedMarkdown = yield* readDraft(merged);
        expect(mergedMarkdown).toContain("Next");
        expect(mergedMarkdown).toContain("Main");
        expect(mergedMarkdown).not.toContain("Draft");
        const pending = yield* merged.preparePublish([]);
        yield* pending.publish;
        expect(yield* opRepo.find({ filter: { branchId } }).exec).toEqual(writes);
      }),
    );
  });

  it("rolls back all client writes and parents if a later edit fails to publish", async () => {
    await runTest(
      Effect.gen(function* () {
        const branches = yield* ClientBranch.Service;
        const writer = yield* OpLogWriter.Service;
        const opRepo = yield* OpRepo.Service;
        const parents = yield* ParentRepo.Service;
        const recordId = Model.RecordId.make("note");
        const createdAt = yield* DateTime.now;
        const payload = encodeParagraph("Main");
        const original = yield* writer.edit({ recordId, createdAt, payload });
        const draft = yield* branches.fork(Model.RecordId.make("alpha"));
        yield* Effect.gen(function* () {
          const writer = yield* OpLogWriter.Service;
          yield* writer.edit({
            id: OplogTables.OpId.make("first"),
            recordId,
            createdAt,
            payload,
          });
          yield* writer.edit({ id: original.id, recordId, createdAt, payload });
        }).pipe(Effect.provide(draft.layer));

        const pending = yield* draft.preparePublish([]);
        yield* Effect.flip(pending.publish);
        expect(yield* opRepo.getMaxLocalSeq().exec).toBe(original.localSeq);
        expect(yield* parents.find(OplogTables.OpId.make("first"))).toEqual([]);
      }),
    );
  });

  it("keeps buffered logs isolated when forks share a layer memo map", async () => {
    await runTest(
      Effect.gen(function* () {
        const branches = yield* ClientBranch.Service;
        const memoMap = yield* Layer.makeMemoMap;
        const scope = yield* Effect.scope;

        const open = Effect.fnUntraced(function* (clientId: string) {
          const fork = yield* branches.fork(Model.RecordId.make(clientId));
          const context = yield* Layer.buildWithMemoMap(fork.layer, memoMap, scope);

          return {
            log: Context.get(context, OpLog.Service),
            writer: Context.get(context, OpLogWriter.Service),
          };
        });

        const alpha = yield* open("alpha");
        const beta = yield* open("beta");

        const edit = yield* alpha.writer.edit({
          recordId: Model.RecordId.make("note"),
          createdAt: yield* DateTime.now,
          payload: encodeParagraph("Alpha"),
        });

        expect(yield* alpha.log.allVisibleRecordOps()).toEqual([edit]);
        expect(yield* beta.log.allVisibleRecordOps()).toEqual([]);
      }),
    );
  });

  it("streams new writes after the draft and keeps only those writes pending", async () => {
    await runTest(
      Effect.gen(function* () {
        const log = yield* OpLog.Service;
        const writer = yield* OpLogWriter.Service;
        const graph = yield* OpGraph.Service;
        const branchId = ClientBranch.branchIdFor(Model.RecordId.make("alpha"));
        const recordId = Model.RecordId.make("streamed");
        const createdAt = yield* DateTime.now;

        const previous = yield* graph.edit({
          branchId,
          recordId,
          payload: encodeParagraph("Previous run"),
          createdAt,
        });

        const main = yield* writer.edit({
          recordId,
          payload: encodeParagraph("Main"),
          createdAt,
        });

        const baseLocalSeq = yield* log.getMaxLocalSeq().exec;

        const draftOps = yield* graph.visibleRecordOps({
          branchId,
          afterLocalSeq: 0,
          upToLocalSeq: previous.localSeq,
        });

        const buffered = yield* OpLogSrcBuffered.make({
          base: log,
          branchId,
          baseLocalSeq,
          draftOps,
        });

        yield* Effect.gen(function* () {
          const log = yield* OpLog.Service;
          expect(yield* OpLogWriter.isWritable).toBe(true);
          const writer = yield* OpLogWriter.require;
          const draftEnd = yield* log.getMaxLocalSeq().exec;
          expect(draftEnd).toBe(baseLocalSeq + 1);
          expect(yield* buffered.pendingWrites).toEqual([]);

          const firstBatch = log.streamBatchMaxLocalSeq({ afterLocalSeq: 0, limit: 10 });
          expect(yield* Stream.runHead(firstBatch)).toEqual(Option.some(baseLocalSeq));
          const latest = log.getMaxLocalSeq().stream;
          expect(yield* Stream.runHead(latest)).toEqual(Option.some(draftEnd));

          const revisions = log.streamForRecord(recordId);
          const initial = Option.getOrThrow(yield* Stream.runHead(revisions));
          expect(initial.map((edit) => edit.id)).toEqual([main.id, previous.id]);

          const stream = log.streamBatchMaxLocalSeq({
            afterLocalSeq: draftEnd,
            limit: 10,
          });

          const nextEnd = yield* stream.pipe(
            Stream.filter((seq) => seq > draftEnd),
            Stream.runHead,
            Effect.forkScoped,
          );

          yield* Effect.yieldNow;

          const created = yield* writer.edit({
            recordId,
            payload: encodeParagraph("Arrived later"),
            createdAt,
          });

          const upToLocalSeq = Option.getOrThrow(yield* Fiber.join(nextEnd));
          expect(created.localSeq).toBe(draftEnd + 1);
          expect(upToLocalSeq).toBe(created.localSeq);

          const draftBatch = log.streamBatchMaxLocalSeq({
            afterLocalSeq: baseLocalSeq,
            limit: 1,
          });

          expect(yield* Stream.runHead(draftBatch)).toEqual(Option.some(draftEnd));
          expect(yield* Stream.runHead(latest)).toEqual(Option.some(created.localSeq));
          expect(yield* buffered.pendingWrites).toEqual([created]);
          expect(created.branchId).toBe(branchId);
          const history = Option.getOrThrow(yield* Stream.runHead(revisions));
          expect(history.map((edit) => edit.id)).toEqual([main.id, previous.id, created.id]);
          const visible = yield* log.visibleRecordOps({ afterLocalSeq: 0, upToLocalSeq });
          expect(visible.map((edit) => edit.id)).toEqual([main.id, previous.id, created.id]);
          expect(yield* log.visibleRecordOps({ afterLocalSeq: draftEnd, upToLocalSeq })).toEqual([
            created,
          ]);
        }).pipe(Effect.provide(buffered.writable));
      }),
    );
  });
});

function draftLayer<R>(draft: { readonly layer: Layer.Layer<R | OpLog.Service> }) {
  // A fresh in-memory projection simulates a fork whose main checkpoint is still zero.
  return Layer.mergeAll(
    DB.Service.layer,
    RecordRepo.Service.layer,
    Materializer.Service.layer,
    PropDef.Service.layer,
    RuleRecord.Service.layer,
    Attrs.Service.layer,
  ).pipe(Layer.provideMerge(draft.layer), Layer.provide(NodeTestRuntime.dbLayer), Layer.fresh);
}

const runDraftScript = Effect.fnUntraced(function* (
  draft: ClientBranch.Fork,
  source: string,
  access: Model.TargetFilter = [],
) {
  const pending = yield* Effect.gen(function* () {
    const materializer = yield* Materializer.Service;
    yield* materializer.catchUp();
    const api = yield* ExecuteApi.makeApi(access);
    yield* ExecuteScript.run(source, "agent", api, NodeTestRuntime.unexpectedDownload);

    return yield* draft.preparePublish(access);
  }).pipe(Effect.provide(draftLayer(draft)));

  yield* pending.publish;
});

const readDraft = Effect.fnUntraced(function* (draft: ClientBranch.Fork) {
  return yield* Effect.gen(function* () {
    const api = yield* ExecuteApi.makeApi();
    const records = yield* api.list();

    return records[0]?.markdown;
  }).pipe(Effect.provide(draftLayer(draft)));
});

function encodeParagraph(text: string) {
  return ProsemirrorEncode.encodeDocument([
    {
      type: "paragraph",
      content: [{ type: "text", text }],
    },
  ]);
}

function runTest<A>(
  program: Effect.Effect<
    A,
    unknown,
    | ClientBranch.Service
    | GraphBackup.Service
    | Layer.Services<typeof NodeTestRuntime.dbLayer>
    | DB.Service
    | OplogDB.Service
    | OpGraph.Service
    | OpRepo.Service
    | ParentRepo.Service
    | OpLog.Service
    | OpLogWriter.Service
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
          ClientBranch.Service.layer,
          GraphBackup.Service.layer,
          MaterializationCheckpointRepo.Service.layer,
          OpGraph.Service.layer,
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
