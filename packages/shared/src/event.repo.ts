import { Query, Cast, Type } from "effect-qb";
import {
  Array,
  Effect,
  Equivalence,
  Layer,
  Option,
  pipe,
  Result,
  Schema,
  Context,
  Stream,
  type DateTime,
  type Types,
} from "effect";
import { DB } from "./db.service";
import { OplogDB } from "./oplog-db.service";
import { OplogTables } from "./oplog.tables";
import { RecordSchema } from "./record.schema";
import { nanoid } from "nanoid";
import { EffectOption } from "./effect/effect-option";

const IMPORT_BACKUP_BATCH_SIZE = 180;

const isMainEvent = Query.and(
  Query.eq(OplogTables.ops.branchId, OplogTables.MAIN_BRANCH),
  Query.eq(OplogTables.ops._tag, "event"),
);

export class Service extends Context.Service<Service>()("EventRepo.Service", {
  make: Effect.gen(function* () {
    const db = yield* OplogDB.Service;

    const countPending = Effect.fn("EventRepo.countPending")(function* () {
      // Acknowledgements update these rows in place; no separate status is stored.
      return yield* db
        .find(
          pendingCountSelect.pipe(
            Query.from(OplogTables.ops),
            Query.where(Query.isNull(OplogTables.ops.commitSeq)),
          ),
        )
        .pipe(Effect.map(Option.match({ onNone: () => 0, onSome: (row) => row.count })));
    });

    const create = Effect.fn("EventRepo.create")(function* (event: Create) {
      yield* Schema.decodeEffect(RecordSchema.CreateId)(event.recordId);

      const row = yield* db
        .find(
          Query.insert(OplogTables.ops, {
            id: event.id ?? nanoid(),
            commitSeq: event.commitSeq ?? null,
            branchId: OplogTables.MAIN_BRANCH,
            _tag: "event" as const,
            recordId: event.recordId,
            payload: event.payload,
            createdAt: event.createdAt,
          }).pipe(Query.returning(eventOpColumns)),
        )
        .pipe(EffectOption.getOrEffect(() => new DB.NotFoundError()));

      return yield* requireEventRecord(row);
    });

    const findByEventId = Effect.fn("EventRepo.findByEventId")(function* (eventId: string) {
      return yield* db
        .find(
          eventSelect.pipe(
            Query.from(OplogTables.ops),
            Query.where(Query.eq(OplogTables.ops.id, eventId)),
          ),
        )
        .pipe(Effect.map(Option.flatMap(toEventRecord)));
    });

    const findPending = Effect.fn("EventRepo.findPending")(function* (limit: number) {
      const rows = yield* db.query(
        eventSelect.pipe(
          Query.from(OplogTables.ops),
          Query.where(Query.and(isMainEvent, Query.isNull(OplogTables.ops.commitSeq))),
          Query.orderBy(OplogTables.ops.localSeq, "asc"),
          Query.limit(limit),
        ),
      );

      return filterEventRecords(rows);
    });

    const listAllForBackup = Effect.fn("EventRepo.listAllForBackup")(function* () {
      const rows = yield* db.query(
        eventSelect.pipe(
          Query.from(OplogTables.ops),
          Query.where(isMainEvent),
          Query.orderBy(OplogTables.ops.localSeq, "asc"),
        ),
      );

      return filterEventRecords(rows);
    });

    const importBackupEvents = Effect.fn("EventRepo.importBackupEvents")(function* (
      events: ReadonlyArray<Create>,
    ) {
      if (events.length === 0) return;

      // Reject reserved IDs across the whole backup before inserting any events.
      for (const event of events) yield* Schema.decodeEffect(RecordSchema.CreateId)(event.recordId);

      yield* db.transaction(
        Effect.forEach(
          // Large backups can exceed SQLite's bound-variable limit if we try to
          // insert every row in a single VALUES statement.
          Array.chunksOf(events, IMPORT_BACKUP_BATCH_SIZE),
          (chunk) => {
            return db.query(
              Query.insert(OplogTables.ops).pipe(
                Query.from(
                  DB.values(
                    OplogTables.ops,
                    Array.map(chunk, (event) => ({
                      id: event.id ?? nanoid(),
                      branchId: OplogTables.MAIN_BRANCH,
                      _tag: "event" as const,
                      recordId: event.recordId,
                      payload: event.payload,
                      createdAt: event.createdAt,
                    })),
                  ),
                ),
                Query.returning(eventOpColumns),
              ),
            );
          },
          {
            concurrency: 1,
            discard: true,
          },
        ),
      );
    });

    const getLastCommitSeq = Effect.fn("EventRepo.getLastCommitSeq")(function* () {
      const result = yield* db.find(lastCommitSelect.pipe(Query.from(OplogTables.ops)));

      return pipe(
        result,
        Option.map((row) => row.commitSeq ?? 0),
        Option.getOrElse(() => 0),
      );
    });

    const getMaxLocalSeq = Effect.fn("EventRepo.getMaxLocalSeq")(function* () {
      return yield* db
        .find(maxLocalSeqSelect.pipe(Query.from(OplogTables.ops), Query.where(isMainEvent)))
        .pipe(Effect.map(Option.match({ onNone: () => 0, onSome: (row) => row.localSeq ?? 0 })));
    });

    const findBetweenLocalSeq = Effect.fn("EventRepo.findBetweenLocalSeq")(function* ({
      afterLocalSeq,
      upToLocalSeq,
      limit,
    }: {
      afterLocalSeq: number;
      upToLocalSeq: number;
      limit: number;
    }) {
      const rows = yield* db.query(
        eventSelect.pipe(
          Query.from(OplogTables.ops),
          Query.where(
            Query.and(
              isMainEvent,
              Query.gt(OplogTables.ops.localSeq, afterLocalSeq),
              Query.lte(OplogTables.ops.localSeq, upToLocalSeq),
            ),
          ),
          Query.orderBy(OplogTables.ops.localSeq, "asc"),
          Query.limit(limit),
        ),
      );

      return filterEventRecords(rows);
    });

    const streamForRecord = Effect.fn("EventRepo.streamForRecord")(function* (
      recordId: RecordSchema.Id,
    ) {
      const stream = yield* db.reactiveQuery(
        eventSelect.pipe(
          Query.from(OplogTables.ops),
          Query.where(Query.and(isMainEvent, Query.eq(OplogTables.ops.recordId, recordId))),
          Query.orderBy(OplogTables.ops.localSeq, "asc"),
        ),
      );

      // SQLite reactivity invalidates on any `ops` write; skip duplicate sequences.
      return stream.pipe(Stream.map(filterEventRecords), Stream.changesWith(sameEventSequence));
    });

    const findUpdatesForRecord = Effect.fn("EventRepo.findUpdatesForRecord")(function* (
      recordId: RecordSchema.Id,
    ) {
      const rows = yield* db.query(
        eventSelect.pipe(
          Query.from(OplogTables.ops),
          Query.where(Query.and(isMainEvent, Query.eq(OplogTables.ops.recordId, recordId))),
          Query.orderBy(OplogTables.ops.localSeq, "asc"),
        ),
      );

      return filterEventRecords(rows);
    });

    const findForRecordBetweenIds = Effect.fn("EventRepo.findForRecordBetweenIds")(function* ({
      recordId,
      afterLocalSeq,
      upToLocalSeq,
    }: {
      recordId: RecordSchema.Id;
      afterLocalSeq: number;
      upToLocalSeq: number;
    }) {
      const rows = yield* db.query(
        eventSelect.pipe(
          Query.from(OplogTables.ops),
          Query.where(
            Query.and(
              isMainEvent,
              Query.eq(OplogTables.ops.recordId, recordId),
              Query.gt(OplogTables.ops.localSeq, afterLocalSeq),
              Query.lte(OplogTables.ops.localSeq, upToLocalSeq),
            ),
          ),
          Query.orderBy(OplogTables.ops.localSeq, "asc"),
        ),
      );

      return filterEventRecords(rows);
    });

    const streamHasPending = Effect.fn("EventRepo.streamHasPending")(function* () {
      const stream = yield* db.reactiveQuery(
        localSeqSelect.pipe(
          Query.from(OplogTables.ops),
          Query.where(Query.isNull(OplogTables.ops.commitSeq)),
          Query.orderBy(OplogTables.ops.localSeq, "asc"),
          Query.limit(1),
        ),
      );

      return stream.pipe(Stream.map((events) => events.length > 0));
    });

    const streamUpdatesForRecord = Effect.fn("EventRepo.streamUpdatesForRecord")(function* ({
      recordId,
      afterLocalSeq,
    }: {
      recordId: RecordSchema.Id;
      afterLocalSeq: number;
    }) {
      const stream = yield* db.reactiveQuery(
        eventSelect.pipe(
          Query.from(OplogTables.ops),
          Query.where(
            Query.and(
              isMainEvent,
              Query.eq(OplogTables.ops.recordId, recordId),
              Query.gt(OplogTables.ops.localSeq, afterLocalSeq),
            ),
          ),
          Query.orderBy(OplogTables.ops.localSeq, "asc"),
        ),
      );

      return stream.pipe(Stream.map(filterEventRecords));
    });

    const streamAfterGlobalId = Effect.fn("EventRepo.streamAfterGlobalId")(function* (
      afterLocalSeq: number,
      limit: number,
    ) {
      const stream = yield* db.reactiveQuery(
        eventSelect.pipe(
          Query.from(OplogTables.ops),
          Query.where(Query.and(isMainEvent, Query.gt(OplogTables.ops.localSeq, afterLocalSeq))),
          Query.orderBy(OplogTables.ops.localSeq, "asc"),
          Query.limit(limit),
        ),
      );

      return stream.pipe(Stream.map(filterEventRecords));
    });

    const markCommitted = Effect.fn("EventRepo.markCommitted")(function* ({
      eventId,
      commitSeq,
    }: {
      eventId: string;
      commitSeq: number;
    }) {
      const row = yield* db
        .find(
          Query.update(OplogTables.ops, {
            commitSeq,
          }).pipe(
            Query.where(Query.eq(OplogTables.ops.id, eventId)),
            Query.returning(eventOpColumns),
          ),
        )
        .pipe(EffectOption.getOrEffect(() => new DB.NotFoundError()));

      return yield* requireEventRecord(row);
    });

    return {
      create,
      findByEventId,
      findBetweenLocalSeq,
      getLastCommitSeq,
      getMaxLocalSeq,
      importBackupEvents,
      findPending,
      countPending,
      streamForRecord,
      findUpdatesForRecord,
      findForRecordBetweenIds,
      listAllForBackup,
      markCommitted,
      streamHasPending,
      streamUpdatesForRecord,
      streamAfterGlobalId,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(OplogDB.Service.layer));
}

export type Repo = (typeof Service)["Service"];

const eventOpColumns = {
  localSeq: OplogTables.ops.localSeq,
  recordId: OplogTables.ops.recordId,
  payload: OplogTables.ops.payload,
  createdAt: OplogTables.ops.createdAt,
  id: OplogTables.ops.id,
  commitSeq: OplogTables.ops.commitSeq,
};

const eventSelect: ReturnType<typeof Query.select<typeof eventOpColumns>> =
  Query.select(eventOpColumns);

type RawEventRow = Query.ResultRow<typeof eventSelect>;

export type Record = {
  readonly localSeq: number;
  readonly recordId: RecordSchema.Id;
  readonly payload: Uint8Array<ArrayBufferLike>;
  readonly createdAt: DateTime.Utc;
  readonly id: string;
  readonly commitSeq: number | null;
};

export type Create = Types.MergeRight<
  Omit<Record, "localSeq">,
  {
    readonly id?: Record["id"];
    readonly commitSeq?: NonNullable<Record["commitSeq"]>;
  }
>;

function toEventRecord(row: RawEventRow): Option.Option<Record> {
  if (row.recordId === null || row.payload === null) return Option.none();

  return Option.some({
    localSeq: row.localSeq,
    recordId: row.recordId,
    payload: row.payload,
    createdAt: row.createdAt,
    id: row.id,
    commitSeq: row.commitSeq,
  });
}

function requireEventRecord(row: RawEventRow) {
  return Option.match(toEventRecord(row), {
    onNone: () => Effect.fail(new DB.NotFoundError()),
    onSome: Effect.succeed,
  });
}

function filterEventRecords(rows: ReadonlyArray<RawEventRow>): ReadonlyArray<Record> {
  return Array.filterMap(rows, (row) => Result.fromOption(toEventRecord(row), () => undefined));
}

const pendingCountSelect = Query.select({
  count: Cast.to(Query.count(OplogTables.ops.localSeq), Type.int()),
});

const lastCommitSelect = Query.select({ commitSeq: Query.max(OplogTables.ops.commitSeq) });

const maxLocalSeqSelect = Query.select({ localSeq: Query.max(OplogTables.ops.localSeq) });

const localSeqSelect = Query.select({ localSeq: OplogTables.ops.localSeq });

const sameEventSequence = Array.makeEquivalence(
  Equivalence.mapInput(Equivalence.Number, (event: Record) => event.localSeq),
);

export * as EventRepo from "./event.repo";
