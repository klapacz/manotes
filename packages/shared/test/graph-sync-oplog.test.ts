import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { DB } from "@manotes/shared/db.service";
import { GraphSyncContext } from "@manotes/shared/graph-sync/context";
import { GraphSyncMessages } from "@manotes/shared/graph-sync/contract/messages";
import { GraphSyncEventLog } from "@manotes/shared/graph-sync/event-log.service";
import { GraphSyncMachineErrors } from "@manotes/shared/graph-sync/machine/errors";
import { OpGraph } from "@manotes/shared/op-graph";
import { OplogTables } from "@manotes/shared/oplog.tables";
import { OpRepo } from "@manotes/shared/oplog/op.repo";
import { ParentRepo } from "@manotes/shared/oplog/parent.repo";
import { RecordSchema } from "@manotes/shared/record.schema";
import { Array, Context, DateTime, Effect, Layer, Option, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { expect, it } from "vite-plus/test";
import { NodeTestRuntime } from "./node-runtime";

const main = OplogTables.BranchId.make("main");

const draft = OplogTables.BranchId.make("draft");

const note = {
  recordId: RecordSchema.Id.make("note"),
  payload: new Uint8Array([0, 0]),
  createdAt: DateTime.makeUnsafe("2026-05-01T10:00:00Z"),
};

it("keeps offline edits as siblings when a device pulls before pushing", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const laptop = yield* makeDevice();
      const phone = yield* makeDevice();

      const a = yield* laptop.graph.edit({ ...note, branchId: main });
      const initial = yield* commitPending(laptop.sync);
      yield* phone.sync.applyCommittedEvents(initial);

      const b = yield* laptop.graph.edit({ ...note, branchId: main });
      const c = yield* phone.graph.edit({ ...note, branchId: main });
      const fromLaptop = yield* commitPending(laptop.sync);
      yield* phone.sync.applyCommittedEvents(fromLaptop);

      const fromPhone = yield* commitPending(phone.sync);
      expect(fromPhone[0].commitSeq).toBe(3);
      yield* laptop.sync.applyCommittedEvents(fromPhone);

      for (const { sync, ops, parents } of [laptop, phone]) {
        expect(yield* parents.find(b.id)).toEqual([a.id]);
        expect(yield* parents.find(c.id)).toEqual([a.id]);
        expect(yield* ops.findHeads({ branchId: main })).toEqual([b.id, c.id].toSorted());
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
      yield* phone.sync.applyCommittedEvents(yield* commitPending(laptop.sync));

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
      expect(edits.map((event) => event.id)).toEqual([x.id, y.id]);
      expect(yield* pending.exec).toBe(false);
      yield* phone.sync.applyCommittedEvents(edits);

      const mergeId = Option.getOrThrow(
        yield* phone.graph.merge({ sourceHeads: [x.id], targetBranchId: main }),
      );

      const merge = yield* commitPending(phone.sync);
      expect(merge.map((event) => event.id)).toEqual([mergeId]);
      yield* laptop.sync.applyCommittedEvents(merge);
      yield* laptop.sync.applyCommittedEvents(merge);

      for (const { sync, ops, parents, graph } of [laptop, phone]) {
        expect(yield* parents.find(mergeId)).toEqual([a.id, x.id].toSorted());
        expect(yield* ops.findHeads({ branchId: main })).toEqual([mergeId]);
        expect(yield* ops.findHeads({ branchId: draft })).toEqual([y.id]);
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
      const limit = GraphSyncEventLog.PUSH_BATCH_SIZE;

      for (let i = 0; i < limit; i++) {
        yield* laptop.graph.edit({ ...note, branchId: draft });
      }

      const child = yield* laptop.graph.edit({ ...note, branchId: draft });
      const first = yield* commitPending(laptop.sync);
      expect(first).toHaveLength(limit);
      yield* phone.sync.applyCommittedEvents(first);

      const second = yield* commitPending(laptop.sync);
      expect(second.map((event) => event.id)).toEqual([child.id]);
      yield* phone.sync.applyCommittedEvents(second);
      expect(yield* phone.parents.find(child.id)).toEqual([Array.lastNonEmpty(first).id]);
      expect(yield* phone.ops.findHeads({ branchId: draft })).toEqual([child.id]);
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
      yield* phone.sync.applyCommittedEvents([first]);

      yield* laptop.graph.edit({ ...note, branchId: main });
      const c = yield* laptop.graph.edit({ ...note, branchId: main });
      const next = yield* commitPending(laptop.sync);

      const [second] = next;
      const third = Array.lastNonEmpty(next);
      const gap = committedEvent({ event: third, commitSeq: 4 });
      const failure = yield* Effect.flip(phone.sync.applyCommittedEvents([first, second, gap]));
      expect(failure).toBeInstanceOf(GraphSyncMachineErrors.NextCommitSeqMismatchError);
      expect(failure).toMatchObject({ expected: 3, actual: 4 });
      expect(yield* phone.ops.findHeads({ branchId: main })).toEqual([a.id]);

      yield* phone.sync.applyCommittedEvents([first, second, second, third]);
      expect(yield* phone.ops.findHeads({ branchId: main })).toEqual([c.id]);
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
      const conflict = committedEvent({ event: first, commitSeq: 2 });
      const failure = yield* Effect.flip(sync.applyCommittedEvents([conflict]));
      expect(failure).toBeInstanceOf(GraphSyncMachineErrors.CommittedEventConflictError);
      expect(failure).toMatchObject({ eventId: op.id, expectedCommitSeq: 1, actualCommitSeq: 2 });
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
      const events = yield* commitPending(laptop.sync);

      // Replay A and C with contiguous sequence numbers, omitting C's parent B.
      const skipped = committedEvent({ event: Array.lastNonEmpty(events), commitSeq: 2 });
      const failure = yield* Effect.flip(phone.sync.applyCommittedEvents([events[0], skipped]));
      expect(failure).toBeInstanceOf(ParentRepo.InvalidParentsError);
      expect(yield* phone.sync.getLastCommitSeq()).toBe(0);
      expect(yield* phone.ops.find().exec).toEqual([]);

      yield* phone.sync.applyCommittedEvents(events);
      expect(yield* phone.ops.findHeads({ branchId: main })).toEqual([c.id]);
      expect(yield* phone.sync.getLastCommitSeq()).toBe(3);
    }).pipe(Effect.scoped),
  );
});

const commitPending = Effect.fnUntraced(function* (sync: typeof GraphSyncEventLog.Service.Service) {
  const { baseCommitSeq, events } = Option.getOrThrow(yield* sync.getPendingCommit());

  const committed = Array.map(events, (event, index) => {
    return committedEvent({ event, commitSeq: baseCommitSeq + index + 1 });
  });

  yield* sync.applyCommittedEvents(committed);

  return committed;
});

function committedEvent({
  event,
  commitSeq,
}: {
  event: GraphSyncMessages.PendingEvent | GraphSyncMessages.CommittedEvent;
  commitSeq: number;
}) {
  const { id, streamRef, payload, createdAt } = event;

  return new GraphSyncMessages.CommittedEvent({ id, streamRef, payload, createdAt, commitSeq });
}

const makeDevice = Effect.fnUntraced(function* () {
  const services = yield* Layer.build(
    Layer.mergeAll(
      GraphSyncEventLog.Service.layer,
      OpGraph.Service.layer,
      OpRepo.Service.layer,
      ParentRepo.Service.layer,
    ).pipe(
      Layer.provide(NodeTestRuntime.dbLayer),
      Layer.provide(
        Layer.succeed(GraphSyncContext.Context, {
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
    sync: Context.get(services, GraphSyncEventLog.Service),
    graph: Context.get(services, OpGraph.Service),
    ops: Context.get(services, OpRepo.Service),
    parents: Context.get(services, ParentRepo.Service),
  };
});
