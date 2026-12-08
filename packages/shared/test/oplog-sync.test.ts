import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { DB } from "@manotes/shared/db.service";
import { GraphSyncContext } from "@manotes/shared/graph-sync/context";
import { GraphSyncCodec } from "@manotes/shared/graph-sync/contract/codec";
import { GraphSyncMessages } from "@manotes/shared/graph-sync/contract/messages";
import { GraphSyncEncryption } from "@manotes/shared/graph-sync/encryption/service";
import { GraphSyncEventLog } from "@manotes/shared/graph-sync/event-log.service";
import { Oplog } from "@manotes/shared/oplog.service";
import { RecordSchema } from "@manotes/shared/record.schema";
import { Array, Context, DateTime, Effect, Layer, Option, Predicate, type Scope } from "effect";
import { Aead, Mac, SecureRandom } from "effect/crypto";
import { Reactivity } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import { NodeTestRuntime } from "./node-runtime";

const createdAt = DateTime.makeUnsafe("2026-04-02T10:00:00.000Z");

const noteId = RecordSchema.Id.make("note-sync-1");

const graphKey = new Uint8Array(32).fill(19);

describe("op-log DAG sync over unchanged E2EE GraphSync protocol", () => {
  it("round-trips event, merge, and abandon ops across devices with exact parents and streamRefs", async () => {
    await runSyncTest(
      Effect.gen(function* () {
        const server = makeInMemorySyncServer();
        const deviceA = yield* makeDevice("device-a");
        const deviceB = yield* makeDevice("device-b");

        const payload1 = new Uint8Array([1, 2, 3]);
        const payload2 = new Uint8Array([4, 5, 6]);
        const payload3 = new Uint8Array([7, 8, 9]);

        yield* Effect.gen(function* () {
          const oplog = yield* Oplog.Service;
          yield* oplog.appendOp(
            Oplog.AppendOpInput.event({
              id: "m0",
              branchId: "main",
              recordId: noteId,
              payload: payload1,
              createdAt,
            }),
          );
          yield* oplog.appendOp(
            Oplog.AppendOpInput.event({
              id: "b1",
              branchId: "draft",
              parents: ["m0"],
              recordId: noteId,
              payload: payload2,
              createdAt,
            }),
          );
          yield* oplog.appendOp(
            Oplog.AppendOpInput.merge({
              id: "merge-1",
              branchId: "main",
              parents: ["m0", "b1"],
              createdAt,
            }),
          );
          yield* oplog.appendOp(
            Oplog.AppendOpInput.event({
              id: "d1",
              branchId: "discard",
              parents: ["merge-1"],
              recordId: noteId,
              payload: payload3,
              createdAt,
            }),
          );
          yield* oplog.appendOp(
            Oplog.AppendOpInput.abandon({
              id: "ab-1",
              branchId: "discard",
              parents: ["d1"],
              createdAt,
            }),
          );
        }).pipe(Effect.provideContext(deviceA));

        const committed = yield* syncDevice(deviceA, server);
        expect(committed).toHaveLength(5);

        // Verify server-visible streamRefs match the record vs branch derivation rules.
        yield* Effect.gen(function* () {
          const encryption = yield* GraphSyncEncryption.Service;
          const recordRef = yield* encryption.deriveRecordStreamRef(noteId);
          const draftRef = yield* encryption.deriveBranchStreamRef("draft");
          const mainBranchRef = yield* encryption.deriveBranchStreamRef("main");
          const discardRef = yield* encryption.deriveBranchStreamRef("discard");

          expect(committed[0]!.streamRef).toEqual(recordRef);
          expect(committed[1]!.streamRef).toEqual(draftRef);
          expect(committed[2]!.streamRef).toEqual(mainBranchRef);
          expect(committed[3]!.streamRef).toEqual(discardRef);
          expect(committed[4]!.streamRef).toEqual(discardRef);
        }).pipe(Effect.provideContext(deviceA));

        // Device B replays everything from the server.
        yield* syncDevice(deviceB, server);

        yield* Effect.gen(function* () {
          const oplog = yield* Oplog.Service;

          const m0 = Option.getOrThrow(yield* oplog.findByOpId("m0"));
          expect(m0.branchId).toBe("main");
          expect(m0._tag).toBe("event");
          expect(m0.recordId).toBe(noteId);
          expect(m0.payload).toEqual(payload1);
          expect(m0.commitSeq).toBe(1);
          expect(yield* oplog.findParents("m0")).toEqual([]);

          const b1 = Option.getOrThrow(yield* oplog.findByOpId("b1"));
          expect(b1.branchId).toBe("draft");
          expect(b1._tag).toBe("event");
          expect(b1.payload).toEqual(payload2);
          expect(b1.commitSeq).toBe(2);
          expect(yield* oplog.findParents("b1")).toEqual(["m0"]);

          const merge1 = Option.getOrThrow(yield* oplog.findByOpId("merge-1"));
          expect(merge1.branchId).toBe("main");
          expect(merge1._tag).toBe("merge");
          expect(merge1.recordId).toBeNull();
          expect(merge1.payload).toBeNull();
          expect(merge1.commitSeq).toBe(3);
          expect(yield* oplog.findParents("merge-1")).toEqual(["b1", "m0"]);

          const ab1 = Option.getOrThrow(yield* oplog.findByOpId("ab-1"));
          expect(ab1.branchId).toBe("discard");
          expect(ab1._tag).toBe("abandon");
          expect(ab1.recordId).toBeNull();
          expect(ab1.payload).toBeNull();
          expect(ab1.commitSeq).toBe(5);
          expect(yield* oplog.findParents("ab-1")).toEqual(["d1"]);

          expect(yield* oplog.findLiveHeads("main")).toEqual(["merge-1"]);
          expect(yield* oplog.findLiveHeads("draft")).toEqual(["b1"]);
          expect(yield* oplog.findLiveHeads("discard")).toEqual([]);
          expect(yield* oplog.listOpenBranches("main")).toEqual([]);
        }).pipe(Effect.provideContext(deviceB));
      }),
    );
  });

  it("converges concurrent merge vs unseen edit identically across devices in both commit orders", async () => {
    for (const firstCommitter of ["merge-first", "edit-first"] as const) {
      await runSyncTest(
        Effect.gen(function* () {
          const server = makeInMemorySyncServer();
          const deviceA = yield* makeDevice(`device-a-${firstCommitter}`);
          const deviceB = yield* makeDevice(`device-b-${firstCommitter}`);

          // Seed shared history: m0 on main, e1 on agent.
          yield* Effect.gen(function* () {
            const oplog = yield* Oplog.Service;
            yield* oplog.appendOp(
              Oplog.AppendOpInput.event({
                id: "m0",
                branchId: "main",
                recordId: noteId,
                payload: new Uint8Array([1]),
                createdAt,
              }),
            );
            yield* oplog.appendOp(
              Oplog.AppendOpInput.event({
                id: "e1",
                branchId: "agent",
                parents: ["m0"],
                recordId: noteId,
                payload: new Uint8Array([2]),
                createdAt,
              }),
            );
          }).pipe(Effect.provideContext(deviceA));

          yield* syncDevice(deviceA, server);
          yield* syncDevice(deviceB, server);

          // Offline divergence: B merges e1 into main, while A writes unseen e2 on agent.
          yield* Effect.gen(function* () {
            const oplog = yield* Oplog.Service;
            yield* oplog.appendOp(
              Oplog.AppendOpInput.merge({
                id: "merge-e1",
                branchId: "main",
                parents: ["m0", "e1"],
                createdAt,
              }),
            );
          }).pipe(Effect.provideContext(deviceB));

          yield* Effect.gen(function* () {
            const oplog = yield* Oplog.Service;
            yield* oplog.appendOp(
              Oplog.AppendOpInput.event({
                id: "e2",
                branchId: "agent",
                parents: ["e1"],
                recordId: noteId,
                payload: new Uint8Array([3]),
                createdAt,
              }),
            );
          }).pipe(Effect.provideContext(deviceA));

          if (firstCommitter === "merge-first") {
            yield* syncDevice(deviceB, server);
            yield* syncDevice(deviceA, server);
            yield* syncDevice(deviceB, server);
          } else {
            yield* syncDevice(deviceA, server);
            yield* syncDevice(deviceB, server);
            yield* syncDevice(deviceA, server);
          }

          for (const device of [deviceA, deviceB]) {
            yield* Effect.gen(function* () {
              const oplog = yield* Oplog.Service;
              expect(yield* oplog.findLiveHeads("main")).toEqual(["merge-e1"]);
              expect(yield* oplog.findLiveHeads("agent")).toEqual(["e2"]);
              expect(yield* oplog.listOpenBranches("main")).toEqual(["agent"]);
              expect((yield* oplog.findUnmergedOps("agent", "main")).map((op) => op.id)).toEqual([
                "e2",
              ]);
            }).pipe(Effect.provideContext(device));
          }
        }),
      );
    }
  });

  it("converges concurrent abandon vs unseen edit across devices without losing causal base", async () => {
    await runSyncTest(
      Effect.gen(function* () {
        const server = makeInMemorySyncServer();
        const deviceA = yield* makeDevice("device-a-abandon");
        const deviceB = yield* makeDevice("device-b-abandon");

        yield* Effect.gen(function* () {
          const oplog = yield* Oplog.Service;
          yield* oplog.appendOp(
            Oplog.AppendOpInput.event({
              id: "m0",
              branchId: "main",
              recordId: noteId,
              payload: new Uint8Array([1]),
              createdAt,
            }),
          );
          yield* oplog.appendOp(
            Oplog.AppendOpInput.event({
              id: "e1",
              branchId: "agent",
              parents: ["m0"],
              recordId: noteId,
              payload: new Uint8Array([2]),
              createdAt,
            }),
          );
        }).pipe(Effect.provideContext(deviceA));

        yield* syncDevice(deviceA, server);
        yield* syncDevice(deviceB, server);

        // Device B abandons e1 while Device A appends e2 on top of e1.
        yield* Effect.gen(function* () {
          const oplog = yield* Oplog.Service;
          yield* oplog.appendOp(
            Oplog.AppendOpInput.abandon({
              id: "ab-e1",
              branchId: "agent",
              parents: ["e1"],
              createdAt,
            }),
          );
        }).pipe(Effect.provideContext(deviceB));

        yield* Effect.gen(function* () {
          const oplog = yield* Oplog.Service;
          yield* oplog.appendOp(
            Oplog.AppendOpInput.event({
              id: "e2",
              branchId: "agent",
              parents: ["e1"],
              recordId: noteId,
              payload: new Uint8Array([3]),
              createdAt,
            }),
          );
        }).pipe(Effect.provideContext(deviceA));

        yield* syncDevice(deviceB, server);
        yield* syncDevice(deviceA, server);
        yield* syncDevice(deviceB, server);

        for (const device of [deviceA, deviceB]) {
          yield* Effect.gen(function* () {
            const oplog = yield* Oplog.Service;
            expect(yield* oplog.findLiveHeads("agent")).toEqual(["e2"]);
            expect(yield* oplog.listOpenBranches("main")).toEqual(["agent"]);
            expect(
              (yield* oplog.findUnmergedOps("agent", "main")).map((op) => op.id).toSorted(),
            ).toEqual(["e1", "e2"]);
          }).pipe(Effect.provideContext(device));
        }
      }),
    );
  });
});

interface InMemorySyncServer {
  readonly log: Array<GraphSyncMessages.CommittedEvent>;
}

function makeInMemorySyncServer(): InMemorySyncServer {
  return { log: [] };
}

/**
 * Mirrors GraphSyncDurableObject's unchanged protocol:
 * 1. Replay any committed events after the client's `lastCommitSeq`.
 * 2. Encode & decode `Commit` via `GraphSyncCodec`, assign monotonic `commitSeq`,
 *    and deliver `CommitAck` back through `GraphSyncCodec`.
 */
function syncDevice(
  device: Context.Context<Oplog.Service | GraphSyncEventLog.Service | GraphSyncEncryption.Service>,
  server: InMemorySyncServer,
) {
  return Effect.gen(function* () {
    const syncLog = yield* GraphSyncEventLog.Service;

    // Step 1: replay committed suffix from server.
    const lastCommitSeq = yield* syncLog.getLastCommitSeq();
    const toReplay = server.log.filter((event) => event.commitSeq > lastCommitSeq);

    if (Array.isReadonlyArrayNonEmpty(toReplay)) {
      const encodedReplay = GraphSyncCodec.encodeServerMessageUnsafe(
        new GraphSyncMessages.Replay({ events: toReplay }),
      );

      const decodedReplay = yield* GraphSyncCodec.decodeServerMessage(encodedReplay);
      expect(Predicate.isTagged(decodedReplay, "Replay")).toBe(true);

      if (Predicate.isTagged(decodedReplay, "Replay")) {
        yield* syncLog.applyCommittedEvents(decodedReplay.events);
      }
    }

    // Step 2: push pending ops through wire Commit -> CommitAck.
    const pendingCommit = yield* syncLog.getPendingCommit();

    if (Option.isNone(pendingCommit)) return Array.empty<GraphSyncMessages.CommittedEvent>();

    const commitMsg = new GraphSyncMessages.Commit({
      baseCommitSeq: pendingCommit.value.baseCommitSeq,
      events: pendingCommit.value.events,
    });

    const encodedCommit = yield* GraphSyncCodec.encodeClientMessage(commitMsg);
    const decodedCommit = yield* GraphSyncCodec.decodeClientMessage(encodedCommit);
    expect(Predicate.isTagged(decodedCommit, "Commit")).toBe(true);

    if (!Predicate.isTagged(decodedCommit, "Commit")) {
      return Array.empty<GraphSyncMessages.CommittedEvent>();
    }

    expect(decodedCommit.baseCommitSeq).toBe(server.log.length);

    const committed = Array.map(decodedCommit.events, (pending) => {
      const nextSeq = server.log.length + 1;

      const entry = new GraphSyncMessages.CommittedEvent({
        id: pending.id,
        streamRef: pending.streamRef,
        payload: pending.payload,
        createdAt: pending.createdAt,
        commitSeq: nextSeq,
      });

      server.log.push(entry);

      return entry;
    });

    const encodedAck = GraphSyncCodec.encodeServerMessageUnsafe(
      new GraphSyncMessages.CommitAck({ events: committed }),
    );

    const decodedAck = yield* GraphSyncCodec.decodeServerMessage(encodedAck);
    expect(Predicate.isTagged(decodedAck, "CommitAck")).toBe(true);

    if (Predicate.isTagged(decodedAck, "CommitAck")) {
      yield* syncLog.applyCommittedEvents(decodedAck.events);
    }

    return committed;
  }).pipe(Effect.provideContext(device));
}

function makeDevice(localGraphId: string) {
  const layer = GraphSyncEventLog.Service.layer.pipe(
    Layer.provideMerge(GraphSyncEncryption.Service.layer),
    Layer.provideMerge(NodeTestRuntime.runtimeLayer),
    Layer.provide(
      Layer.succeed(GraphSyncContext.Context, {
        graphId: "graph-sync-dag-test",
        graphKey,
      }),
    ),
    Layer.provide(
      Layer.succeed(DB.Config, {
        localGraphId,
        databasePath: ":memory:",
        oplogDatabasePath: ":memory:",
      }),
    ),
    Layer.provide(
      Layer.mergeAll(Aead.layerWebCrypto, Mac.layerWebCrypto).pipe(
        Layer.provideMerge(SecureRandom.layerWebCrypto),
      ),
    ),
    Layer.provide(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(Reactivity.layer),
  );

  return Layer.build(layer);
}

function runSyncTest(program: Effect.Effect<void, unknown, Scope.Scope>) {
  return Effect.runPromise(Effect.scoped(program));
}
