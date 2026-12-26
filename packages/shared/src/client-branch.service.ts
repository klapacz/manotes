import { Array, Context, Effect, Filter, Layer, Schema, Struct } from "effect";
import { EventLog } from "./event-log.service";
import { EventRepo } from "./event.repo";
import { Oplog } from "./oplog";
import { OplogDB } from "./oplog-db.service";
import { OpRepo } from "./oplog/op.repo";
import { OplogTables } from "./oplog.tables";
import type { RecordSchema } from "./record.schema";

export const branchIdFor = (clientId: RecordSchema.Id) => {
  return OplogTables.BranchId.make(`client:${clientId}`);
};

export class Service extends Context.Service<Service>()("ClientBranch.Service", {
  make: Effect.gen(function* () {
    const db = yield* OplogDB.Service;
    const events = yield* EventRepo.Service;
    const ops = yield* OpRepo.Service;
    const oplog = yield* Oplog.Service;

    const snapshot = Effect.fn("ClientBranch.snapshot")(function* (branchId: OplogTables.BranchId) {
      const baseLocalSeq = yield* events.getMaxLocalSeq();
      const mainHeads = yield* ops.findHeads({ branchId: EventRepo.mainBranchId });
      const clientHeads = yield* ops.findHeads({ branchId });

      return { baseLocalSeq, mainHeads, clientHeads };
    }, db.transaction);

    const fork = Effect.fn("ClientBranch.fork")(function* (clientId: RecordSchema.Id) {
      const branchId = branchIdFor(clientId);
      const base = yield* snapshot(branchId);

      const draftEdits = yield* unmergedEdits({
        sourceHeads: base.clientHeads,
        targetHeads: base.mainHeads,
      });

      const buffered = yield* EventLog.makeBuffered({
        base: events,
        baseLocalSeq: base.baseLocalSeq,
        draftEdits,
      });

      const publish = Effect.fn("ClientBranch.publish")(function* () {
        const writes = yield* buffered.pendingWrites;

        if (writes.length === 0) return;

        // Only the first edit joins the heads seen at fork time. Later edits form a chain.
        yield* Effect.reduce(
          writes,
          () => Array.appendAll(base.mainHeads, base.clientHeads),
          Effect.fnUntraced(function* (parentIds, event) {
            const op = Edit.make({
              id: yield* decodeOpId(event.id),
              branchId,
              recordId: event.recordId,
              payload: event.payload,
              createdAt: event.createdAt,
              commitSeq: null,
            });

            yield* oplog.append({ op, parentIds });

            return [op.id];
          }),
        ).pipe(db.transaction);
      });

      return { layer: buffered.layer, publish };
    });

    const unmergedEdits = Effect.fnUntraced(function* (heads: {
      readonly sourceHeads: ReadonlyArray<OplogTables.OpId>;
      readonly targetHeads: ReadonlyArray<OplogTables.OpId>;
    }) {
      if (heads.sourceHeads.length === 0) return [];

      const opIds = yield* oplog.diff(heads);

      if (opIds.length === 0) return [];

      const edits = yield* ops.find({ filter: { opIds, tag: "edit" } });

      return Array.filterMap(edits, Filter.tagged("edit"));
    });

    return { fork };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide([
      EventRepo.Service.layer,
      OpRepo.Service.layer,
      Oplog.Service.layer,
      OplogDB.Service.layer,
    ]),
  );
}

export type Fork = Effect.Success<ReturnType<(typeof Service)["Service"]["fork"]>>;

const Edit = OplogTables.Op.cases.edit.mapFields(Struct.omit(["localSeq"]));

const decodeOpId = Schema.decodeEffect(OplogTables.OpId);

export * as ClientBranch from "./client-branch.service";
