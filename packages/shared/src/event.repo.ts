import { Query, Cast, Type } from "effect-qb";
import {
  Array,
  Effect,
  Equivalence,
  Layer,
  Option,
  pipe,
  Schema,
  Context,
  Stream,
  type Types,
} from "effect";
import { DB } from "./db.service";
import { OplogDB } from "./oplog-db.service";
import { OplogTables } from "./oplog.tables";
import { RecordSchema } from "./record.schema";
import { nanoid } from "nanoid";
import { EffectOption } from "./effect/effect-option";

const IMPORT_BACKUP_BATCH_SIZE = 180;

export class Service extends Context.Service<Service>()("EventRepo.Service", {
  make: Effect.gen(function* () {
    const db = yield* OplogDB.Service;

    const countPending = Effect.fn("EventRepo.countPending")(function* () {
      // Acknowledgements update these rows in place; no separate status is stored.
      return yield* db
        .find(
          pendingCountSelect.pipe(
            Query.from(OplogTables.events),
            Query.where(Query.isNull(OplogTables.events.commitSeq)),
          ),
        )
        .pipe(Effect.map(Option.match({ onNone: () => 0, onSome: (row) => row.count })));
    });

    const create = Effect.fn("EventRepo.create")(function* (event: Create) {
      yield* Schema.decodeEffect(RecordSchema.CreateId)(event.recordId);

      return yield* db
        .find(
          Query.insert(OplogTables.events, {
            recordId: event.recordId,
            payload: event.payload,
            createdAt: event.createdAt,
            id: event.id ?? nanoid(),
            commitSeq: event.commitSeq ?? null,
          }).pipe(Query.returning(OplogTables.events.columns)),
        )
        .pipe(EffectOption.getOrEffect(() => new DB.NotFoundError()));
    });

    const deleteByLocalSeq = Effect.fn("EventRepo.delete")(function* (localSeq: number) {
      return yield* db
        .find(
          Query.delete(OplogTables.events).pipe(
            Query.where(Query.eq(OplogTables.events.localSeq, localSeq)),
            Query.returning(OplogTables.events.columns),
          ),
        )
        .pipe(EffectOption.getOrEffect(() => new DB.NotFoundError()));
    });

    const findByEventId = Effect.fn("EventRepo.findByEventId")(function* (eventId: string) {
      return yield* db.find(
        eventSelect.pipe(
          Query.from(OplogTables.events),
          Query.where(Query.eq(OplogTables.events.id, eventId)),
        ),
      );
    });

    const findPending = Effect.fn("EventRepo.findPending")(function* (limit: number) {
      const events = yield* db.query(
        eventSelect.pipe(
          Query.from(OplogTables.events),
          Query.where(Query.isNull(OplogTables.events.commitSeq)),
          Query.orderBy(OplogTables.events.localSeq, "asc"),
          Query.limit(limit),
        ),
      );

      return events;
    });

    const listAllForBackup = Effect.fn("EventRepo.listAllForBackup")(function* () {
      const events = yield* db.query(
        eventSelect.pipe(
          Query.from(OplogTables.events),
          Query.orderBy(OplogTables.events.localSeq, "asc"),
        ),
      );

      return events;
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
              Query.insert(OplogTables.events).pipe(
                Query.from(
                  DB.values(
                    OplogTables.events,
                    Array.map(chunk, (event) => ({
                      recordId: event.recordId,
                      payload: event.payload,
                      createdAt: event.createdAt,
                      id: event.id ?? nanoid(),
                    })),
                  ),
                ),
                Query.returning(OplogTables.events.columns),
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
      const result = yield* db.find(lastCommitSelect.pipe(Query.from(OplogTables.events)));

      return pipe(
        result,
        Option.map((row) => row.commitSeq ?? 0),
        Option.getOrElse(() => 0),
      );
    });

    const getMaxLocalSeq = Effect.fn("EventRepo.getMaxLocalSeq")(function* () {
      return yield* db
        .find(maxLocalSeqSelect.pipe(Query.from(OplogTables.events)))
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
      return yield* db.query(
        eventSelect.pipe(
          Query.from(OplogTables.events),
          Query.where(
            Query.and(
              Query.gt(OplogTables.events.localSeq, afterLocalSeq),
              Query.lte(OplogTables.events.localSeq, upToLocalSeq),
            ),
          ),
          Query.orderBy(OplogTables.events.localSeq, "asc"),
          Query.limit(limit),
        ),
      );
    });

    const streamForRecord = Effect.fn("EventRepo.streamForRecord")(function* (
      recordId: RecordSchema.Id,
    ) {
      const stream = yield* db.reactiveQuery(
        eventSelect.pipe(
          Query.from(OplogTables.events),
          Query.where(Query.eq(OplogTables.events.recordId, recordId)),
          Query.orderBy(OplogTables.events.localSeq, "asc"),
        ),
      );

      // SQLite reactivity invalidates on any `events` write; skip duplicate sequences.
      return Stream.changesWith(stream, sameEventSequence);
    });

    const findUpdatesForRecord = Effect.fn("EventRepo.findUpdatesForRecord")(function* (
      recordId: RecordSchema.Id,
    ) {
      const events = yield* db.query(
        eventSelect.pipe(
          Query.from(OplogTables.events),
          Query.where(Query.eq(OplogTables.events.recordId, recordId)),
          Query.orderBy(OplogTables.events.localSeq, "asc"),
        ),
      );

      return events;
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
      const events = yield* db.query(
        eventSelect.pipe(
          Query.from(OplogTables.events),
          Query.where(
            Query.and(
              Query.eq(OplogTables.events.recordId, recordId),
              Query.gt(OplogTables.events.localSeq, afterLocalSeq),
              Query.lte(OplogTables.events.localSeq, upToLocalSeq),
            ),
          ),
          Query.orderBy(OplogTables.events.localSeq, "asc"),
        ),
      );

      return events;
    });

    const streamHasPending = Effect.fn("EventRepo.streamHasPending")(function* () {
      const stream = yield* db.reactiveQuery(
        localSeqSelect.pipe(
          Query.from(OplogTables.events),
          Query.where(Query.isNull(OplogTables.events.commitSeq)),
          Query.orderBy(OplogTables.events.localSeq, "asc"),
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
          Query.from(OplogTables.events),
          Query.where(
            Query.and(
              Query.eq(OplogTables.events.recordId, recordId),
              Query.gt(OplogTables.events.localSeq, afterLocalSeq),
            ),
          ),
          Query.orderBy(OplogTables.events.localSeq, "asc"),
        ),
      );

      return stream;
    });

    const streamAfterGlobalId = Effect.fn("EventRepo.streamAfterGlobalId")(function* (
      afterLocalSeq: number,
      limit: number,
    ) {
      const stream = yield* db.reactiveQuery(
        eventSelect.pipe(
          Query.from(OplogTables.events),
          Query.where(Query.gt(OplogTables.events.localSeq, afterLocalSeq)),
          Query.orderBy(OplogTables.events.localSeq, "asc"),
          Query.limit(limit),
        ),
      );

      return stream;
    });

    const markCommitted = Effect.fn("EventRepo.markCommitted")(function* ({
      eventId,
      commitSeq,
    }: {
      eventId: string;
      commitSeq: number;
    }) {
      return yield* db
        .find(
          Query.update(OplogTables.events, {
            commitSeq,
          }).pipe(
            Query.where(Query.eq(OplogTables.events.id, eventId)),
            Query.returning(OplogTables.events.columns),
          ),
        )
        .pipe(EffectOption.getOrEffect(() => new DB.NotFoundError()));
    });

    return {
      create,
      deleteByLocalSeq,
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

const pendingCountSelect = Query.select({
  count: Cast.to(Query.count(OplogTables.events.localSeq), Type.int()),
});

const eventSelect: ReturnType<typeof Query.select<typeof OplogTables.events.columns>> =
  Query.select(OplogTables.events.columns);

export type Record = Query.ResultRow<typeof eventSelect>;

export type Create = Types.MergeRight<
  Omit<Record, "localSeq">,
  {
    readonly id?: Record["id"];
    readonly commitSeq?: NonNullable<Record["commitSeq"]>;
  }
>;

const lastCommitSelect = Query.select({ commitSeq: Query.max(OplogTables.events.commitSeq) });

const maxLocalSeqSelect = Query.select({ localSeq: Query.max(OplogTables.events.localSeq) });

const localSeqSelect = Query.select({ localSeq: OplogTables.events.localSeq });

const sameEventSequence = Array.makeEquivalence(
  Equivalence.mapInput(Equivalence.Number, (event: Record) => event.localSeq),
);

export * as EventRepo from "./event.repo";
