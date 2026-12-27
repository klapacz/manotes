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

    const exportBackup = Effect.fn("GraphBackupService.exportBackup")(function* (input: {
      readonly sourceGraphDisplayName: string;
    }) {
      const exportedAt = yield* DateTime.now;
      const ops = yield* opRepo.find().exec;
      const parentIdsByOp = yield* parents.findMany(Array.map(ops, (op) => op.id));

      return {
        version: 3,
        exportedAt,
        sourceGraphDisplayName: input.sourceGraphDisplayName,
        ops: Array.map(ops, (op) => ({
          ...withoutSequenceNumbers(op),
          parentIds: parentIdsByOp.get(op.id) ?? [],
        })),
      } satisfies GraphBackupSchema.Bundle;
    }, db.transaction);

    const restore = Effect.fn("GraphBackupService.restore")(function* (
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
  });
}

// Omit fields per case to keep the edit and merge payload types distinct.
const withoutSequenceNumbers = OplogTables.Op.match({
  edit: Struct.omit(["localSeq", "commitSeq"]),
  merge: Struct.omit(["localSeq", "commitSeq"]),
});

const withoutParents = GraphBackupSchema.Op.match({
  edit: Struct.omit(["parentIds"]),
  merge: Struct.omit(["parentIds"]),
});

export * as GraphBackup from "./service";
