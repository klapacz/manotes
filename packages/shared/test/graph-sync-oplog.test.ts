import * as Y from "yjs";
import * as Model from "@manotes/model";
import { Buffer } from "node:buffer";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { DB } from "@manotes/shared/db.service";
import { GraphSyncContext } from "@manotes/shared/graph-sync/context";
import { GraphSyncMessages } from "@manotes/shared/graph-sync/contract/messages";
import { GraphSyncOpLog } from "@manotes/shared/graph-sync/op-log.service";
import { GraphSyncMachineErrors } from "@manotes/shared/graph-sync/machine/errors";
import { OpGraph } from "@manotes/shared/op-graph";
import { OplogTables } from "@manotes/shared/oplog.tables";
import { OpRepo } from "@manotes/shared/oplog/op.repo";
import { ParentRepo } from "@manotes/shared/oplog/parent.repo";
import { Array, Context, DateTime, Effect, Layer, Option, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { expect, expectTypeOf, it } from "vite-plus/test";
import { NodeTestRuntime } from "./node-runtime";

const main = OplogTables.BranchId.make("main");

const draft = OplogTables.BranchId.make("draft");

const note = {
  recordId: Model.RecordId.make("note"),
  payload: new Uint8Array([0, 0]),
  createdAt: DateTime.makeUnsafe("2026-05-01T10:00:00Z"),
};

it("replays an existing Dust edit and a new upload in one batch", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      // Encoded by Dust b1c2a002 with the test graph key and the note above.
      const edit = new GraphSyncMessages.CommittedOp({
        id: "old-edit",
        commitSeq: 1,
        createdAt: note.createdAt,
        streamRef: Buffer.from("ey3zl9OhT4ZHKiNlUerAcAy+I4JgXaPEXAZDiFcISjY=", "base64"),
        payload: Buffer.from(
          "3gADp3ZlcnNpb24Boml2sE9SZlFBcXJvV0NVMTkwL22qY2lwaGVydGV4dNlsalRtVUtZamw3NEFqVEt3OFg0L3FmUFp4TlNVVm1sVkJSVDJWcys1YXhWQ3puc3R6ejlFN2tuRFRSZlN5R3BOZjgzeGV0aHJqUXh5RWt2N29xRVBONmpBVW01eG03ckU4R3ZVNTZFWFFKdGs9",
          "base64",
        ),
      });

      const laptop = yield* makeDevice(() => Effect.void);
      yield* laptop.sync.applyCommittedOps([edit]);

      const upload = yield* laptop.graph.upload({
        ...note,
        recordId: Model.RecordId.make("take"),
        branchId: main,
      });

      const [next] = yield* commitPending(laptop.sync);

      const phone = yield* makeDevice();
      yield* phone.sync.applyCommittedOps([edit, next]);
      expect(yield* phone.sync.getLastCommitSeq()).toBe(2);
      expect(yield* phone.parents.find(upload.id)).toEqual([edit.id]);
    }).pipe(Effect.scoped),
  );
});

it("holds back a file introduction on a draft until its bytes are uploaded", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const recordId = Model.RecordId.make("take");
      const cause = { status: 503 };
      let online = false;
      const calls: Model.RecordId[] = [];

      const laptop = yield* makeDevice((id) => {
        calls.push(id);

        if (online) return Effect.void;

        return Effect.fail(new GraphSyncMachineErrors.FilePublishFailed({ recordId: id, cause }));
      });

      const phone = yield* makeDevice();
      const doc = new Y.Doc();
      doc.getMap("attrs").set("_tag", "file");

      const upload = yield* laptop.graph.upload({
        ...note,
        branchId: draft,
        recordId,
        payload: Y.encodeStateAsUpdate(doc),
      });

      doc.destroy();
      const failure = yield* Effect.flip(laptop.sync.getPendingCommit());
      expectTypeOf(failure._tag).not.toEqualTypeOf<string>();
      expect(failure).toBeInstanceOf(GraphSyncMachineErrors.FilePublishFailed);
      expect(failure).toMatchObject({ recordId, cause });
      expect(yield* laptop.sync.hasPending().exec).toBe(true);
      online = true;
      yield* phone.sync.applyCommittedOps(yield* commitPending(laptop.sync));
      expect(calls).toEqual([recordId, recordId]);
      expect(yield* phone.opRepo.find().exec).toEqual([{ ...upload, commitSeq: 1 }]);

      // A regular edit can contain the entire file document. Only the tag triggers publication.
      online = false;
      yield* laptop.graph.edit({ ...note, branchId: draft, recordId, payload: upload.payload });
      yield* laptop.graph.merge({
        sourceHeads: yield* laptop.opRepo.findHeads({ branchId: draft }),
        targetBranchId: main,
      });
      yield* phone.sync.applyCommittedOps(yield* commitPending(laptop.sync));
      expect(calls).toEqual([recordId, recordId]);

      const ops = yield* phone.graph.visibleRecordOps({
        branchId: main,
        afterLocalSeq: 0,
        upToLocalSeq: 3,
      });

      expect(ops.map((op) => op._tag)).toEqual(["upload", "edit"]);
    }).pipe(Effect.scoped),
  );
});

it("keeps offline edits as siblings when a device pulls before pushing", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const laptop = yield* makeDevice();
      const phone = yield* makeDevice();

      const a = yield* laptop.graph.edit({ ...note, branchId: main });
      const initial = yield* commitPending(laptop.sync);
      yield* phone.sync.applyCommittedOps(initial);

      const b = yield* laptop.graph.edit({ ...note, branchId: main });
      const c = yield* phone.graph.edit({ ...note, branchId: main });
      const fromLaptop = yield* commitPending(laptop.sync);
      yield* phone.sync.applyCommittedOps(fromLaptop);

      const fromPhone = yield* commitPending(phone.sync);
      expect(fromPhone[0].commitSeq).toBe(3);
      yield* laptop.sync.applyCommittedOps(fromPhone);

      for (const { sync, opRepo, parents } of [laptop, phone]) {
        expect(yield* parents.find(b.id)).toEqual([a.id]);
        expect(yield* parents.find(c.id)).toEqual([a.id]);
        expect(yield* opRepo.findHeads({ branchId: main })).toEqual([b.id, c.id].toSorted());
        expect(yield* sync.getLastCommitSeq()).toBe(3);
        expect(yield* sync.getPendingCommit()).toEqual(Option.none());
      }
    }).pipe(Effect.scoped),
  );
});

it("syncs a draft and a merge while keeping later draft work out of main", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const laptop = yield* makeDevice();
      const phone = yield* makeDevice();
      const a = yield* laptop.graph.edit({ ...note, branchId: main });
      yield* phone.sync.applyCommittedOps(yield* commitPending(laptop.sync));

      const x = yield* laptop.graph.append({
        op: OplogTables.NewEdit.make({
          ...note,
          id: OplogTables.OpId.make("x"),
          branchId: draft,
        }),
        parentIds: [a.id],
      });

      const y = yield* laptop.graph.edit({ ...note, branchId: draft });
      const pending = laptop.sync.hasPending();
      expect(yield* pending.exec).toBe(true);
      expect(yield* Stream.runHead(pending.stream)).toEqual(Option.some(true));

      const edits = yield* commitPending(laptop.sync);
      expect(edits.map((op) => op.id)).toEqual([x.id, y.id]);
      expect(yield* pending.exec).toBe(false);
      yield* phone.sync.applyCommittedOps(edits);

      const mergeId = Option.getOrThrow(
        yield* phone.graph.merge({ sourceHeads: [x.id], targetBranchId: main }),
      );

      const merge = yield* commitPending(phone.sync);
      expect(merge.map((op) => op.id)).toEqual([mergeId]);
      yield* laptop.sync.applyCommittedOps(merge);
      yield* laptop.sync.applyCommittedOps(merge);

      for (const { sync, opRepo, parents, graph } of [laptop, phone]) {
        expect(yield* parents.find(mergeId)).toEqual([a.id, x.id].toSorted());
        expect(yield* opRepo.findHeads({ branchId: main })).toEqual([mergeId]);
        expect(yield* opRepo.findHeads({ branchId: draft })).toEqual([y.id]);
        expect(yield* graph.diff({ sourceHeads: [y.id], targetHeads: [mergeId] })).toEqual([y.id]);
        expect(yield* sync.getPendingCommit()).toEqual(Option.none());
        expect(yield* sync.getLastCommitSeq()).toBe(4);
      }
    }).pipe(Effect.scoped),
  );
});

it("sends a parent before its child across the commit batch limit", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const laptop = yield* makeDevice();
      const phone = yield* makeDevice();
      const limit = GraphSyncOpLog.PUSH_BATCH_SIZE;

      for (let i = 0; i < limit; i++) {
        yield* laptop.graph.edit({ ...note, branchId: draft });
      }

      const child = yield* laptop.graph.edit({ ...note, branchId: draft });
      const first = yield* commitPending(laptop.sync);
      expect(first).toHaveLength(limit);
      yield* phone.sync.applyCommittedOps(first);

      const second = yield* commitPending(laptop.sync);
      expect(second.map((op) => op.id)).toEqual([child.id]);
      yield* phone.sync.applyCommittedOps(second);
      expect(yield* phone.parents.find(child.id)).toEqual([Array.lastNonEmpty(first).id]);
      expect(yield* phone.opRepo.findHeads({ branchId: draft })).toEqual([child.id]);
    }).pipe(Effect.scoped),
  );
});

it("skips duplicates during replay and rolls back the batch on a gap", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const laptop = yield* makeDevice();
      const phone = yield* makeDevice();
      const a = yield* laptop.graph.edit({ ...note, branchId: main });
      const [first] = yield* commitPending(laptop.sync);
      yield* phone.sync.applyCommittedOps([first]);

      yield* laptop.graph.edit({ ...note, branchId: main });
      const c = yield* laptop.graph.edit({ ...note, branchId: main });
      const next = yield* commitPending(laptop.sync);

      const [second] = next;
      const third = Array.lastNonEmpty(next);
      const gap = committedOp({ op: third, commitSeq: 4 });
      const failure = yield* Effect.flip(phone.sync.applyCommittedOps([first, second, gap]));
      expect(failure).toBeInstanceOf(GraphSyncMachineErrors.NextCommitSeqMismatchError);
      expect(failure).toMatchObject({ expected: 3, actual: 4 });
      expect(yield* phone.opRepo.findHeads({ branchId: main })).toEqual([a.id]);

      yield* phone.sync.applyCommittedOps([first, second, second, third]);
      expect(yield* phone.opRepo.findHeads({ branchId: main })).toEqual([c.id]);
      expect(yield* phone.sync.getLastCommitSeq()).toBe(3);
    }).pipe(Effect.scoped),
  );
});

it("rejects a second commit sequence for an acknowledged operation", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const { graph, sync } = yield* makeDevice();
      const op = yield* graph.edit({ ...note, branchId: main });
      const [first] = yield* commitPending(sync);
      const conflict = committedOp({ op: first, commitSeq: 2 });
      const failure = yield* Effect.flip(sync.applyCommittedOps([conflict]));
      expect(failure).toBeInstanceOf(GraphSyncMachineErrors.CommittedOpConflictError);
      expect(failure).toMatchObject({ opId: op.id, expectedCommitSeq: 1, actualCommitSeq: 2 });
      expect(yield* sync.getLastCommitSeq()).toBe(1);
    }).pipe(Effect.scoped),
  );
});

it("rolls back the entire replay and cursor if a parent is missing", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const laptop = yield* makeDevice();
      const phone = yield* makeDevice();
      yield* laptop.graph.edit({ ...note, branchId: main });
      yield* laptop.graph.edit({ ...note, branchId: main });
      const c = yield* laptop.graph.edit({ ...note, branchId: main });
      const ops = yield* commitPending(laptop.sync);

      // Replay A and C with contiguous sequence numbers, omitting C's parent B.
      const skipped = committedOp({ op: Array.lastNonEmpty(ops), commitSeq: 2 });
      const failure = yield* Effect.flip(phone.sync.applyCommittedOps([ops[0], skipped]));
      expect(failure).toBeInstanceOf(ParentRepo.InvalidParentsError);
      expect(yield* phone.sync.getLastCommitSeq()).toBe(0);
      expect(yield* phone.opRepo.find().exec).toEqual([]);

      yield* phone.sync.applyCommittedOps(ops);
      expect(yield* phone.opRepo.findHeads({ branchId: main })).toEqual([c.id]);
      expect(yield* phone.sync.getLastCommitSeq()).toBe(3);
    }).pipe(Effect.scoped),
  );
});

const commitPending = Effect.fnUntraced(function* (sync: typeof GraphSyncOpLog.Service.Service) {
  const { baseCommitSeq, ops } = Option.getOrThrow(yield* sync.getPendingCommit());

  const committed = Array.map(ops, (op, index) => {
    return committedOp({ op, commitSeq: baseCommitSeq + index + 1 });
  });

  yield* sync.applyCommittedOps(committed);

  return committed;
});

function committedOp({
  op,
  commitSeq,
}: {
  op: GraphSyncMessages.PendingOp | GraphSyncMessages.CommittedOp;
  commitSeq: number;
}) {
  const { id, streamRef, payload, createdAt } = op;

  return new GraphSyncMessages.CommittedOp({ id, streamRef, payload, createdAt, commitSeq });
}

const makeDevice = Effect.fnUntraced(function* (
  publishFile: (typeof GraphSyncContext.Context.Service)["publishFile"] = () => {
    return Effect.die("Unexpected file upload");
  },
) {
  const services = yield* Layer.build(
    Layer.mergeAll(
      GraphSyncOpLog.Service.layer,
      OpGraph.Service.layer,
      OpRepo.Service.layer,
      ParentRepo.Service.layer,
    ).pipe(
      Layer.provide(NodeTestRuntime.dbLayer),
      Layer.provide(
        Layer.succeed(GraphSyncContext.Context, {
          publishFile,
          graphId: "graph",
          graphKey: new Uint8Array(32).fill(7),
        }),
      ),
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
      Layer.fresh,
    ),
  );

  return {
    sync: Context.get(services, GraphSyncOpLog.Service),
    graph: Context.get(services, OpGraph.Service),
    opRepo: Context.get(services, OpRepo.Service),
    parents: Context.get(services, ParentRepo.Service),
  };
});
