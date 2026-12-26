import {
  Array,
  Context,
  Effect,
  Equivalence,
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

// Only the legacy event API assumes that all edits belong to main.
const MAIN_EDITS = { branchId: OplogTables.BranchId.make("main"), tag: "edit" } as const;

type EventFilter = {
  readonly opId?: OpFilter.Filter["opId"];
  readonly recordId?: OpFilter.Filter["recordId"];
  readonly pending?: OpFilter.Filter["pending"];
  readonly afterLocalSeq?: OpFilter.Filter["afterLocalSeq"];
  readonly upToLocalSeq?: OpFilter.Filter["upToLocalSeq"];
};

export class Service extends Context.Service<Service>()("EventRepo.Service", {
  make: Effect.gen(function* () {
    const ops = yield* OpRepo.Service;
    const oplog = yield* Oplog.Service;

    const find = (filter: EventFilter, limit?: number) => {
      return ops.find({ filter: { ...filter, ...MAIN_EDITS }, limit }).pipe(Effect.map(toEvents));
    };

    const stream = (filter: EventFilter, limit?: number) => {
      return ops
        .stream({ filter: { ...filter, ...MAIN_EDITS }, limit })
        .pipe(Effect.map(Stream.map(toEvents)));
    };

    const create = Effect.fn("EventRepo.create")(function* (event: Create) {
      // Replayed events carry no parents. Local heads may include edits the sender never saw.
      if (event.commitSeq !== undefined) {
        const row = yield* toRootEdit(event, event.commitSeq);

        return yield* requireEvent(yield* ops.insert(row));
      }

      const op = yield* oplog.edit({
        branchId: MAIN_EDITS.branchId,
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
      const rows = yield* Effect.forEach(events, (event) => toRootEdit(event, null));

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

    const streamForRecord = Effect.fn("EventRepo.streamForRecord")(function* (
      recordId: RecordSchema.Id,
    ) {
      const updates = yield* stream({ recordId });

      // SQLite reactivity invalidates on any op write, including sync acknowledgements.
      return updates.pipe(Stream.changesWith(sameEventSequence));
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
      getMaxLocalSeq: () => ops.getMaxLocalSeq(MAIN_EDITS),
      findPending: (limit: number) => find({ pending: true }, limit),
      listAllForBackup: () => find({}),
      findBetweenLocalSeq: ({
        limit,
        ...range
      }: {
        afterLocalSeq: number;
        upToLocalSeq: number;
        limit: number;
      }) => find(range, limit),
      findUpdatesForRecord: (recordId: RecordSchema.Id) => find({ recordId }),
      findForRecordBetweenIds: (range: {
        recordId: RecordSchema.Id;
        afterLocalSeq: number;
        upToLocalSeq: number;
      }) => find(range),
      streamAfterGlobalId: (afterLocalSeq: number, limit: number) => {
        return stream({ afterLocalSeq }, limit);
      },
      streamHasPending: () => ops.streamHasPending(MAIN_EDITS),
      streamUpdatesForRecord: (range: { recordId: RecordSchema.Id; afterLocalSeq: number }) => {
        return stream(range);
      },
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
  Omit<Record, "localSeq">,
  {
    readonly id?: Record["id"];
    readonly commitSeq?: NonNullable<Record["commitSeq"]>;
  }
>;

const Edit = OplogTables.Op.cases.edit.mapFields(Struct.omit(["localSeq"]));

const decodeOpId = Schema.decodeEffect(OplogTables.OpId);

const toRootEdit = Effect.fnUntraced(function* (event: Create, commitSeq: number | null) {
  return Edit.make({
    id: yield* decodeOpId(event.id ?? nanoid()),
    recordId: yield* Schema.decodeEffect(RecordSchema.CreateId)(event.recordId),
    branchId: MAIN_EDITS.branchId,
    payload: event.payload,
    createdAt: event.createdAt,
    commitSeq,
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

const sameEventSequence = Array.makeEquivalence(
  Equivalence.mapInput(Equivalence.Number, (event: Record) => event.localSeq),
);

export * as EventRepo from "./event.repo";
