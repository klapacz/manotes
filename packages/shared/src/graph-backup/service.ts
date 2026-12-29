import type * as Model from "@manotes/model";
import { Array, Context, DateTime, Effect, Layer, Struct } from "effect";
import { OpGraph } from "../op-graph";
import { OplogDB } from "../oplog-db.service";
import { OplogTables } from "../oplog.tables";
import { OpRepo } from "../oplog/op.repo";
import { ParentRepo } from "../oplog/parent.repo";
import { GraphBackupSchema } from "./schema";

export class Service extends Context.Service<Service>()("GraphBackup.Service", {
  make: Effect.gen(function* () {
    const db = yield* OplogDB.Service;
    const opRepo = yield* OpRepo.Service;
    const parents = yield* ParentRepo.Service;

    const snapshot = Effect.fn("GraphBackupService.snapshot")(function* () {
      const ops = yield* opRepo.find().exec;
      const parentIdsByOp = yield* parents.findMany(Array.map(ops, (op) => op.id));

      return Array.map(ops, (op) => {
        return GraphBackupSchema.Op.make({ ...op, parentIds: parentIdsByOp.get(op.id) ?? [] });
      });
    }, db.transaction);

    const exportBackup = Effect.fn("GraphBackupService.exportBackup")(function* <E, R>(input: {
      readonly sourceGraphDisplayName: string;
      readonly readFile: (id: Model.RecordId) => Effect.Effect<Uint8Array, E, R>;
    }) {
      const exportedAt = yield* DateTime.now;
      const ops = yield* snapshot();

      // The full log includes archived files and unmerged branches.
      const uploads = Array.filter(ops, GraphBackupSchema.Op.guards.upload);

      const files = yield* Effect.forEach(
        uploads,
        Effect.fnUntraced(function* (op) {
          const bytes = yield* input.readFile(op.recordId);

          return { recordId: op.recordId, bytes };
        }),
      );

      return {
        version: 3,
        exportedAt,
        sourceGraphDisplayName: input.sourceGraphDisplayName,
        ops,
        files,
      } satisfies GraphBackupSchema.Bundle;
    });

    const restore = Effect.fn("GraphBackupService.restore")(function* <E, R>(
      backup: GraphBackupSchema.Bundle,
      writeFile: (id: Model.RecordId, bytes: Uint8Array) => Effect.Effect<void, E, R>,
    ) {
      const checked = yield* GraphBackupSchema.Bundle.makeEffect(backup);

      // Store every file before making its upload visible in the new graph.
      yield* Effect.forEach(checked.files, (file) => writeFile(file.recordId, file.bytes), {
        discard: true,
      });

      yield* restoreOps(checked);
    });

    const restoreOps = Effect.fn("GraphBackupService.restoreOps")(function* (
      backup: GraphBackupSchema.Bundle,
    ) {
      // The new graph has its own sync cursor. All restored operations start pending.
      yield* opRepo.insertMany(
        Array.map(backup.ops, (op) => ({
          ...withoutParents(op),
          commitSeq: null,
        })),
      );

      yield* parents.insertMany(
        Array.flatMap(backup.ops, (op) => {
          return Array.map(op.parentIds, (parentId) => ({ opId: op.id, parentId }));
        }),
      );
    }, db.transaction);

    return { exportBackup, restore };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide([OpRepo.Service.layer, ParentRepo.Service.layer, OplogDB.Service.layer]),
  );
}

// Older files contain one ordered stream. Chain it so the next edit has a single parent.
export function fromEvents(backup: GraphBackupSchema.EventBundle): GraphBackupSchema.Bundle {
  const ops = Array.map(backup.events, (event, index) => {
    const previous = backup.events[index - 1];

    return GraphBackupSchema.Op.cases.edit.make({
      ...event,
      id: OplogTables.OpId.make(event.id),
      branchId: OpGraph.mainBranchId,
      parentIds: previous ? [OplogTables.OpId.make(previous.id)] : [],
    });
  });

  return GraphBackupSchema.Bundle.make({
    version: 3,
    exportedAt: backup.exportedAt,
    sourceGraphDisplayName: backup.sourceGraphDisplayName,
    ops,
    files: [],
  });
}

// Omit fields per case to keep record and merge payload types distinct.
const withoutParents = GraphBackupSchema.Op.match({
  edit: Struct.omit(["parentIds"]),
  upload: Struct.omit(["parentIds"]),
  merge: Struct.omit(["parentIds"]),
});

export * as GraphBackup from "./service";
