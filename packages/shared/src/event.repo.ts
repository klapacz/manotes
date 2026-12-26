import {
  Array,
  Context,
  Effect,
  Filter,
  Layer,
  Option,
  Result,
  Schema,
  Stream,
  Struct,
  type Types,
} from "effect";
import { nanoid } from "nanoid";
import { DB } from "./db.service";
import { Oplog } from "./oplog";
import type { OpFilter } from "./oplog/op.filter";
import { OpRepo } from "./oplog/op.repo";
import { OplogTables } from "./oplog.tables";
import { RecordSchema } from "./record.schema";

export const mainBranchId = OplogTables.BranchId.make("main");

const MAIN_EDITS = { branchId: mainBranchId, tag: "edit" } as const;

type EventFilter = Partial<Pick<OpFilter.Filter, "opId" | "pending">>;

export class Service extends Context.Service<Service>()("EventRepo.Service", {
  make: Effect.gen(function* () {
    const ops = yield* OpRepo.Service;
    const oplog = yield* Oplog.Service;

    const find = (filter: EventFilter, limit?: number) => {
      return ops.find({ filter: { ...filter, ...MAIN_EDITS }, limit }).pipe(Effect.map(toEvents));
    };

    const create = Effect.fn("EventRepo.create")(function* (event: Create) {
      const op = yield* oplog.edit({
        branchId: mainBranchId,
        id: yield* decodeOpId(event.id ?? nanoid()),
        recordId: event.recordId,
        payload: event.payload,
        createdAt: event.createdAt,
      });

      return yield* requireEvent(op);
    });

    const findByEventId = Effect.fn("EventRepo.findByEventId")(function* (eventId: string) {
      const opId = Schema.decodeOption(OplogTables.OpId)(eventId);

      if (Option.isNone(opId)) return Option.none();

      return Array.head(yield* find({ opId: opId.value }));
    });

    const importBackupEvents = Effect.fn("EventRepo.importBackupEvents")(function* (
      events: ReadonlyArray<Create>,
    ) {
      if (events.length === 0) return;

      // Validate the entire backup before writing. Imported edits start pending.
      const rows = yield* Effect.forEach(events, toBackupEdit);

      yield* ops.insertMany(rows);
    });

    const markCommitted = Effect.fn("EventRepo.markCommitted")(function* ({
      eventId,
      commitSeq,
    }: {
      eventId: string;
      commitSeq: number;
    }) {
      const opId = Schema.decodeOption(OplogTables.OpId)(eventId);

      if (Option.isNone(opId)) return yield* new DB.NotFoundError();

      return yield* ops
        .markCommitted({ ...MAIN_EDITS, opId: opId.value, commitSeq })
        .pipe(Effect.flatMap(requireEvent));
    });

    const getMaxLocalSeq = () => ops.getMaxLocalSeq({ branchId: mainBranchId });

    const visibleEdits = Effect.fn("EventRepo.visibleEdits")(function* (range: {
      readonly recordId?: RecordSchema.Id;
      readonly afterLocalSeq: number;
      readonly upToLocalSeq: number;
    }) {
      const edits = yield* oplog.visibleEdits({
        branchId: mainBranchId,
        recordId: range.recordId,
        afterLocalSeq: range.afterLocalSeq,
        upToLocalSeq: range.upToLocalSeq,
      });

      return toEvents(edits);
    });

    const allVisibleEdits = Effect.fnUntraced(function* (recordId?: RecordSchema.Id) {
      return yield* visibleEdits({
        recordId,
        afterLocalSeq: 0,
        upToLocalSeq: yield* getMaxLocalSeq(),
      });
    });

    const streamBatchMaxLocalSeq = (input: {
      readonly afterLocalSeq: number;
      readonly limit?: number;
    }) => {
      return ops.streamBatchMaxLocalSeq({
        branchId: mainBranchId,
        afterLocalSeq: input.afterLocalSeq,
        limit: input.limit,
      });
    };

    const streamUpdatesForRecord = Effect.fn("EventRepo.streamUpdatesForRecord")(function* (input: {
      readonly recordId: RecordSchema.Id;
      readonly afterLocalSeq: number;
    }) {
      const maxLocalSeq = yield* streamBatchMaxLocalSeq({ afterLocalSeq: input.afterLocalSeq });

      // A merge advances the cursor even when every edit it reveals has an older localSeq.
      return Stream.mapAccumEffect(
        maxLocalSeq,
        () => input.afterLocalSeq,
        Effect.fnUntraced(function* (afterLocalSeq, upToLocalSeq) {
          const edits = yield* visibleEdits({
            recordId: input.recordId,
            afterLocalSeq,
            upToLocalSeq,
          });

          return [upToLocalSeq, [edits]] as const;
        }),
      );
    });

    const streamForRecord = Effect.fn("EventRepo.streamForRecord")(function* (
      recordId: RecordSchema.Id,
    ) {
      const updates = yield* streamUpdatesForRecord({ recordId, afterLocalSeq: 0 });

      // Revisions use original edit order, even when a merge reveals an older edit.
      return updates.pipe(
        Stream.mapAccum(
          () => Array.empty<Record>(),
          (history, edits) => {
            if (edits.length === 0) return [history, [history]] as const;

            const next = Array.appendAll(history, edits).sort((a, b) => a.localSeq - b.localSeq);

            return [next, [next]] as const;
          },
        ),
        Stream.changes,
      );
    });

    return {
      create,
      findByEventId,
      importBackupEvents,
      markCommitted,
      streamForRecord,
      countPending: () => ops.countPending(MAIN_EDITS),
      // The sync cursor covers the entire log, across branches and operation types.
      getLastCommitSeq: ops.getLastCommitSeq,
      getMaxLocalSeq,
      visibleEdits,
      streamBatchMaxLocalSeq,
      streamUpdatesForRecord,
      findPending: (limit: number) => find({ pending: true }, limit),
      listAllForBackup: () => allVisibleEdits(),
      findUpdatesForRecord: (recordId: RecordSchema.Id) => allVisibleEdits(recordId),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide([OpRepo.Service.layer, Oplog.Service.layer]),
  );
}

export type Repo = (typeof Service)["Service"];

export type Record = Types.MergeRight<
  Omit<OplogTables.EditOp, "_tag" | "branchId">,
  { readonly id: string }
>;

export type Create = Types.MergeRight<
  Omit<Record, "localSeq" | "commitSeq">,
  { readonly id?: Record["id"] }
>;

const Edit = OplogTables.Op.cases.edit.mapFields(Struct.omit(["localSeq"]));

const decodeOpId = Schema.decodeEffect(OplogTables.OpId);

const toBackupEdit = Effect.fnUntraced(function* (event: Create) {
  return Edit.make({
    id: yield* decodeOpId(event.id ?? nanoid()),
    recordId: yield* Schema.decodeEffect(RecordSchema.CreateId)(event.recordId),
    branchId: mainBranchId,
    payload: event.payload,
    createdAt: event.createdAt,
    commitSeq: null,
  });
});

const toEvent = (op: OplogTables.Op) => {
  return Filter.tagged("edit")(op).pipe(
    Result.map((edit): Record => Struct.omit(edit, ["_tag", "branchId"])),
  );
};

const toEvents = (ops: ReadonlyArray<OplogTables.Op>): ReadonlyArray<Record> => {
  return Array.filterMap(ops, toEvent);
};

const requireEvent = (op: OplogTables.Op) => {
  return Effect.fromResult(toEvent(op)).pipe(Effect.mapError(() => new DB.NotFoundError()));
};

export * as EventRepo from "./event.repo";
