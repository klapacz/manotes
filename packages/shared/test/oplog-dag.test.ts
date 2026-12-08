import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { DB } from "@manotes/shared/db.service";
import { EventRepo } from "@manotes/shared/event.repo";
import { OplogDB } from "@manotes/shared/oplog-db.service";
import { Oplog } from "@manotes/shared/oplog.service";
import { OplogTables } from "@manotes/shared/oplog.tables";
import { RecordSchema } from "@manotes/shared/record.schema";
import { DateTime, Effect, Layer, type Scope } from "effect";
import { Reactivity } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";
import { NodeTestRuntime } from "./node-runtime";

const createdAt = DateTime.makeUnsafe("2026-04-01T12:00:00.000Z");

const noteId = RecordSchema.Id.make("note-1");

const payload = new Uint8Array([1, 2, 3]);

describe("oplog DAG writes and reachability", () => {
  it("chains default parents on main via Oplog.Service and EventRepo, and imports backup chains", async () => {
    await runTest(
      Effect.gen(function* () {
        const oplog = yield* Oplog.Service;
        const eventRepo = yield* EventRepo.Service;

        const m1 = yield* eventRepo.create({
          id: "m1",
          recordId: noteId,
          payload,
          createdAt,
        });

        const m2 = yield* eventRepo.create({
          id: "m2",
          recordId: noteId,
          payload,
          createdAt,
        });

        expect(yield* oplog.findParents(m1.id)).toEqual([]);
        expect(yield* oplog.findParents(m2.id)).toEqual(["m1"]);
        expect(yield* oplog.findLiveHeads(OplogTables.MAIN_BRANCH)).toEqual(["m2"]);

        yield* eventRepo.importBackupEvents([
          { id: "m3", recordId: noteId, payload, createdAt },
          { id: "m4", recordId: noteId, payload, createdAt },
        ]);

        expect(yield* oplog.findParents("m3")).toEqual(["m2"]);
        expect(yield* oplog.findParents("m4")).toEqual(["m3"]);
        expect(yield* oplog.findLiveHeads(OplogTables.MAIN_BRANCH)).toEqual(["m4"]);
      }),
    );
  });

  it("derives unmerged ops and open branches symmetrically without any inMain column", async () => {
    await runTest(
      Effect.gen(function* () {
        const oplog = yield* Oplog.Service;
        const oplogSql = yield* OplogDB.SqlClient;

        const columns = yield* oplogSql<{ name: string }>`PRAGMA table_info(ops)`;
        expect(columns.map((column) => column.name)).not.toContain("inMain");

        yield* oplog.appendOp(
          Oplog.AppendOpInput.event({
            id: "m0",
            branchId: "main",
            recordId: noteId,
            payload,
            createdAt,
          }),
        );
        yield* oplog.appendOp(
          Oplog.AppendOpInput.event({
            id: "b1",
            branchId: "draft",
            parents: ["m0"],
            recordId: noteId,
            payload,
            createdAt,
          }),
        );
        yield* oplog.appendOp(
          Oplog.AppendOpInput.event({
            id: "b2",
            branchId: "draft",
            recordId: noteId,
            payload,
            createdAt,
          }),
        );

        // Main head is untouched by forking a new branch.
        expect(yield* oplog.findLiveHeads("main")).toEqual(["m0"]);
        expect(yield* oplog.findLiveHeads("draft")).toEqual(["b2"]);
        expect(yield* oplog.listOpenBranches("main")).toEqual(["draft"]);
        expect((yield* oplog.findUnmergedOps("draft", "main")).map((op) => op.id)).toEqual([
          "b1",
          "b2",
        ]);

        // Pulling newer main into draft never leaks main ops into draft's unmerged set.
        yield* oplog.appendOp(
          Oplog.AppendOpInput.event({
            id: "m1",
            branchId: "main",
            recordId: noteId,
            payload,
            createdAt,
          }),
        );
        yield* oplog.appendOp(
          Oplog.AppendOpInput.merge({
            id: "pull-m1",
            branchId: "draft",
            parents: ["b2", "m1"],
            createdAt,
          }),
        );
        yield* oplog.appendOp(
          Oplog.AppendOpInput.event({
            id: "b3",
            branchId: "draft",
            recordId: noteId,
            payload,
            createdAt,
          }),
        );

        expect((yield* oplog.findUnmergedOps("draft", "main")).map((op) => op.id)).toEqual([
          "b1",
          "b2",
          "pull-m1",
          "b3",
        ]);

        // Merging draft into main closes draft without mutating draft's branch_heads.
        yield* oplog.appendOp(
          Oplog.AppendOpInput.merge({
            id: "merge-draft",
            branchId: "main",
            parents: ["m1", "b3"],
            createdAt,
          }),
        );

        expect(yield* oplog.findLiveHeads("main")).toEqual(["merge-draft"]);
        expect(yield* oplog.findLiveHeads("draft")).toEqual(["b3"]);
        expect(yield* oplog.findUnmergedOps("draft", "main")).toEqual([]);
        expect(yield* oplog.listOpenBranches("main")).toEqual([]);
      }),
    );
  });

  it("handles merge vs concurrent unseen edit identically across arrival orders", async () => {
    const ops: ReadonlyArray<Oplog.AppendRemoteOpInput> = [
      Oplog.AppendRemoteOpInput.event({
        id: "m0",
        commitSeq: 1,
        branchId: "main",
        parents: [],
        recordId: noteId,
        payload,
        createdAt,
      }),
      Oplog.AppendRemoteOpInput.event({
        id: "e1",
        commitSeq: 2,
        branchId: "agent",
        parents: ["m0"],
        recordId: noteId,
        payload,
        createdAt,
      }),
      Oplog.AppendRemoteOpInput.merge({
        id: "merge-e1",
        commitSeq: 3,
        branchId: "main",
        parents: ["m0", "e1"],
        createdAt,
      }),
      Oplog.AppendRemoteOpInput.event({
        id: "e2",
        commitSeq: 4,
        branchId: "agent",
        parents: ["e1"],
        recordId: noteId,
        payload,
        createdAt,
      }),
    ];

    const orders = [
      ["m0", "e1", "merge-e1", "e2"],
      ["m0", "e1", "e2", "merge-e1"],
      ["m0", "merge-e1", "e2", "e1"],
    ];

    for (const order of orders) {
      await runTest(
        Effect.gen(function* () {
          const oplog = yield* Oplog.Service;
          const byId = new Map(ops.map((op) => [op.id, op]));

          for (const id of order) {
            yield* oplog.appendRemoteOp(byId.get(id)!);
          }

          expect(yield* oplog.findLiveHeads("main")).toEqual(["merge-e1"]);
          expect(yield* oplog.findLiveHeads("agent")).toEqual(["e2"]);
          expect(yield* oplog.listOpenBranches("main")).toEqual(["agent"]);
          expect((yield* oplog.findUnmergedOps("agent", "main")).map((op) => op.id)).toEqual([
            "e2",
          ]);
        }),
      );
    }
  });

  it("handles plain abandon and abandon vs concurrent unseen edit across arrival orders", async () => {
    // Plain abandon closes the branch cleanly.
    await runTest(
      Effect.gen(function* () {
        const oplog = yield* Oplog.Service;

        yield* oplog.appendOp(
          Oplog.AppendOpInput.event({
            id: "m0",
            branchId: "main",
            recordId: noteId,
            payload,
            createdAt,
          }),
        );
        yield* oplog.appendOp(
          Oplog.AppendOpInput.event({
            id: "e1",
            branchId: "discarded",
            parents: ["m0"],
            recordId: noteId,
            payload,
            createdAt,
          }),
        );
        yield* oplog.appendOp(
          Oplog.AppendOpInput.abandon({
            id: "ab1",
            branchId: "discarded",
            parents: ["e1"],
            createdAt,
          }),
        );

        expect(yield* oplog.findLiveHeads("discarded")).toEqual([]);
        expect(yield* oplog.findUnmergedOps("discarded", "main")).toEqual([]);
        expect(yield* oplog.listOpenBranches("main")).toEqual([]);
      }),
    );

    // Concurrent edit e2 (parent: e1) alongside abandon(e1) keeps branch open with e1 preserved.
    const ops: ReadonlyArray<Oplog.AppendRemoteOpInput> = [
      Oplog.AppendRemoteOpInput.event({
        id: "m0",
        commitSeq: 1,
        branchId: "main",
        parents: [],
        recordId: noteId,
        payload,
        createdAt,
      }),
      Oplog.AppendRemoteOpInput.event({
        id: "e1",
        commitSeq: 2,
        branchId: "agent",
        parents: ["m0"],
        recordId: noteId,
        payload,
        createdAt,
      }),
      Oplog.AppendRemoteOpInput.abandon({
        id: "ab1",
        commitSeq: 3,
        branchId: "agent",
        parents: ["e1"],
        createdAt,
      }),
      Oplog.AppendRemoteOpInput.event({
        id: "e2",
        commitSeq: 4,
        branchId: "agent",
        parents: ["e1"],
        recordId: noteId,
        payload,
        createdAt,
      }),
    ];

    const orders = [
      ["m0", "e1", "ab1", "e2"],
      ["m0", "e1", "e2", "ab1"],
      ["m0", "ab1", "e2", "e1"],
    ];

    for (const order of orders) {
      await runTest(
        Effect.gen(function* () {
          const oplog = yield* Oplog.Service;
          const byId = new Map(ops.map((op) => [op.id, op]));

          for (const id of order) {
            yield* oplog.appendRemoteOp(byId.get(id)!);
          }

          expect(yield* oplog.findLiveHeads("agent")).toEqual(["e2"]);
          expect(yield* oplog.listOpenBranches("main")).toEqual(["agent"]);

          const unmergedIds = (yield* oplog.findUnmergedOps("agent", "main"))
            .map((op) => op.id)
            .toSorted();

          expect(unmergedIds).toEqual(["e1", "e2"]);
        }),
      );
    }
  });

  it("supports multi-head convergence, offline double-merge, and idempotent remote replays", async () => {
    await runTest(
      Effect.gen(function* () {
        const oplog = yield* Oplog.Service;

        yield* oplog.appendOp(
          Oplog.AppendOpInput.event({
            id: "m0",
            branchId: "main",
            recordId: noteId,
            payload,
            createdAt,
          }),
        );
        yield* oplog.appendOp(
          Oplog.AppendOpInput.event({
            id: "h1",
            branchId: "feat",
            parents: ["m0"],
            recordId: noteId,
            payload,
            createdAt,
          }),
        );
        yield* oplog.appendOp(
          Oplog.AppendOpInput.event({
            id: "h2",
            branchId: "feat",
            parents: ["m0"],
            recordId: noteId,
            payload,
            createdAt,
          }),
        );

        expect(yield* oplog.findLiveHeads("feat")).toEqual(["h1", "h2"]);

        // Two offline devices both merge h1 into main.
        yield* oplog.appendOp(
          Oplog.AppendOpInput.merge({
            id: "merge-a",
            branchId: "main",
            parents: ["m0", "h1"],
            createdAt,
          }),
        );
        yield* oplog.appendOp(
          Oplog.AppendOpInput.merge({
            id: "merge-b",
            branchId: "main",
            parents: ["m0", "h1"],
            createdAt,
          }),
        );

        expect(yield* oplog.findLiveHeads("main")).toEqual(["merge-a", "merge-b"]);
        // Only h2 remains unmerged on feat.
        expect((yield* oplog.findUnmergedOps("feat", "main")).map((op) => op.id)).toEqual(["h2"]);
        expect(yield* oplog.listOpenBranches("main")).toEqual(["feat"]);

        // Next edit on main converges both merge heads automatically.
        yield* oplog.appendOp(
          Oplog.AppendOpInput.event({
            id: "m1",
            branchId: "main",
            recordId: noteId,
            payload,
            createdAt,
          }),
        );
        expect(yield* oplog.findParents("m1")).toEqual(["merge-a", "merge-b"]);
        expect(yield* oplog.findLiveHeads("main")).toEqual(["m1"]);

        // Next edit on feat converges [h1, h2] into a single head h3.
        yield* oplog.appendOp(
          Oplog.AppendOpInput.event({
            id: "h3",
            branchId: "feat",
            recordId: noteId,
            payload,
            createdAt,
          }),
        );
        expect(yield* oplog.findParents("h3")).toEqual(["h1", "h2"]);
        expect(yield* oplog.findLiveHeads("feat")).toEqual(["h3"]);
        expect((yield* oplog.findUnmergedOps("feat", "main")).map((op) => op.id)).toEqual([
          "h2",
          "h3",
        ]);

        // Idempotent duplicate remote op replay does not alter heads or parents.
        const replay = yield* oplog.appendRemoteOp(
          Oplog.AppendRemoteOpInput.event({
            id: "h1",
            commitSeq: 99,
            branchId: "feat",
            parents: ["m0"],
            recordId: noteId,
            payload,
            createdAt,
          }),
        );

        expect(replay.id).toBe("h1");
        expect(yield* oplog.findLiveHeads("feat")).toEqual(["h3"]);
      }),
    );
  });

  it("handles nested branches (B2 forked from B1) symmetrically for any target", async () => {
    await runTest(
      Effect.gen(function* () {
        const oplog = yield* Oplog.Service;

        yield* oplog.appendOp(
          Oplog.AppendOpInput.event({
            id: "m0",
            branchId: "main",
            recordId: noteId,
            payload,
            createdAt,
          }),
        );
        yield* oplog.appendOp(
          Oplog.AppendOpInput.event({
            id: "b1-a",
            branchId: "B1",
            parents: ["m0"],
            recordId: noteId,
            payload,
            createdAt,
          }),
        );
        yield* oplog.appendOp(
          Oplog.AppendOpInput.event({
            id: "b1-b",
            branchId: "B1",
            recordId: noteId,
            payload,
            createdAt,
          }),
        );
        yield* oplog.appendOp(
          Oplog.AppendOpInput.event({
            id: "b2-x",
            branchId: "B2",
            parents: ["b1-a"],
            recordId: noteId,
            payload,
            createdAt,
          }),
        );

        expect(yield* oplog.listOpenBranches("main")).toEqual(["B1", "B2"]);
        // main is at m0, which is already an ancestor of B1, so only B2 is ahead of B1.
        expect(yield* oplog.listOpenBranches("B1")).toEqual(["B2"]);
        expect((yield* oplog.findUnmergedOps("B2", "B1")).map((op) => op.id)).toEqual(["b2-x"]);
        expect((yield* oplog.findUnmergedOps("B2", "main")).map((op) => op.id)).toEqual([
          "b1-a",
          "b2-x",
        ]);

        // Partially merge b1-a into main.
        yield* oplog.appendOp(
          Oplog.AppendOpInput.merge({
            id: "merge-b1-a",
            branchId: "main",
            parents: ["m0", "b1-a"],
            createdAt,
          }),
        );
        expect((yield* oplog.findUnmergedOps("B1", "main")).map((op) => op.id)).toEqual(["b1-b"]);
        expect((yield* oplog.findUnmergedOps("B2", "main")).map((op) => op.id)).toEqual(["b2-x"]);

        // Merge B2 into B1: B2 is now closed relative to B1, still open relative to main.
        yield* oplog.appendOp(
          Oplog.AppendOpInput.merge({
            id: "merge-b2-to-b1",
            branchId: "B1",
            parents: ["b1-b", "b2-x"],
            createdAt,
          }),
        );
        expect(yield* oplog.findUnmergedOps("B2", "B1")).toEqual([]);
        expect(yield* oplog.listOpenBranches("B1")).toEqual(["main"]);
        expect(yield* oplog.listOpenBranches("main")).toEqual(["B1", "B2"]);
        expect((yield* oplog.findUnmergedOps("B1", "main")).map((op) => op.id)).toEqual([
          "b1-b",
          "b2-x",
          "merge-b2-to-b1",
        ]);

        // Merge B1 into main: both B1 and B2 are transitively merged and closed.
        yield* oplog.appendOp(
          Oplog.AppendOpInput.merge({
            id: "merge-b1-to-main",
            branchId: "main",
            parents: ["merge-b1-a", "merge-b2-to-b1"],
            createdAt,
          }),
        );
        expect(yield* oplog.findUnmergedOps("B1", "main")).toEqual([]);
        expect(yield* oplog.findUnmergedOps("B2", "main")).toEqual([]);
        expect(yield* oplog.listOpenBranches("main")).toEqual([]);
      }),
    );
  });

  it("maintains identical heads when remote ops arrive out of causal order", async () => {
    const chain: ReadonlyArray<Oplog.AppendRemoteOpInput> = [
      Oplog.AppendRemoteOpInput.event({
        id: "x1",
        commitSeq: 1,
        branchId: "feat",
        parents: [],
        recordId: noteId,
        payload,
        createdAt,
      }),
      Oplog.AppendRemoteOpInput.event({
        id: "x2",
        commitSeq: 2,
        branchId: "feat",
        parents: ["x1"],
        recordId: noteId,
        payload,
        createdAt,
      }),
      Oplog.AppendRemoteOpInput.event({
        id: "x3",
        commitSeq: 3,
        branchId: "feat",
        parents: ["x2"],
        recordId: noteId,
        payload,
        createdAt,
      }),
    ];

    for (const order of [
      ["x3", "x1", "x2"],
      ["x3", "x2", "x1"],
      ["x2", "x3", "x1"],
    ]) {
      await runTest(
        Effect.gen(function* () {
          const oplog = yield* Oplog.Service;
          const byId = new Map(chain.map((op) => [op.id, op]));

          for (const id of order) {
            yield* oplog.appendRemoteOp(byId.get(id)!);
          }

          expect(yield* oplog.findLiveHeads("feat")).toEqual(["x3"]);
          expect(
            (yield* oplog.findUnmergedOps("feat", "main")).map((op) => op.id).toSorted(),
          ).toEqual(["x1", "x2", "x3"]);
        }),
      );
    }
  });
});

function runTest(
  program: Effect.Effect<
    void,
    unknown,
    Oplog.Service | EventRepo.Service | OplogDB.Service | OplogDB.SqlClient | Scope.Scope
  >,
) {
  return Effect.runPromise(
    program.pipe(
      Effect.provide(NodeTestRuntime.runtimeLayer),
      Effect.provide(
        Layer.succeed(DB.Config, {
          localGraphId: "oplog-dag-test",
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
