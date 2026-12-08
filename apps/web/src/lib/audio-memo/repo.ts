import { Query } from "effect-qb";
import { type Array, DateTime, Effect, Schema, Stream, Types } from "effect";
import { DB } from "@manotes/shared/db.service";
import { OplogDB } from "@manotes/shared/oplog-db.service";
import { EffectOption } from "@manotes/shared/effect/effect-option";
import { OplogTables } from "../oplog.tables";
import { AudioMemoIntent } from "./intent";

export type Record = Types.MergeRight<
  Row,
  { recordedAt: DateTime.Utc; intent: AudioMemoIntent.Record }
>;

export type Filter = { path?: string; state?: Array.NonEmptyReadonlyArray<Record["state"]> };

export const list = Effect.fn("AudioMemoRepo.list")(function* (
  filter: Filter,
  order: "asc" | "desc",
) {
  const db = yield* OplogDB.Service;
  const rows = yield* db.query(select(filter, order));

  return yield* Effect.forEach(rows, (row) => decode(row));
});

export const listReactive = (filter: Filter, order: "asc" | "desc") => {
  return OplogDB.Service.use((db) => db.reactiveQuery(select(filter, order))).pipe(
    Stream.unwrap,
    Stream.mapEffect((rows) => Effect.forEach(rows, (row) => decode(row))),
  );
};

export const get = Effect.fn("AudioMemoRepo.get")(function* (path: string) {
  const db = yield* OplogDB.Service;

  return yield* db
    .find(
      recordingSelect.pipe(
        Query.from(OplogTables.recordings),
        Query.where(Query.eq(OplogTables.recordings.path, path)),
      ),
    )
    .pipe(EffectOption.traverseOrElse(decode, () => new DB.NotFoundError()));
});

export const insert = Effect.fn("AudioMemoRepo.insert")(function* (recording: Record) {
  const db = yield* OplogDB.Service;
  const intent = yield* AudioMemoIntent.encode(recording.intent);
  yield* db.query(
    Query.insert(OplogTables.recordings, {
      ...recording,
      intent,
      recordedAt: DateTime.formatIso(recording.recordedAt),
    }).pipe(Query.onConflict("path"), Query.returning(OplogTables.recordings.columns)),
  );
});

export const update = Effect.fn("AudioMemoRepo.update")(function* (
  filter: Filter,
  values: Partial<Omit<Record, "path">>,
) {
  const db = yield* OplogDB.Service;

  const encoded = {
    ...values,
    intent: values.intent === undefined ? undefined : yield* AudioMemoIntent.encode(values.intent),
    recordedAt: values.recordedAt === undefined ? undefined : DateTime.formatIso(values.recordedAt),
  };

  yield* db.query(
    Query.update(OplogTables.recordings, encoded).pipe(
      Query.where(where(filter)),
      Query.returning(OplogTables.recordings.columns),
    ),
  );
});

export const remove = Effect.fn("AudioMemoRepo.remove")(function* (path: string) {
  const db = yield* OplogDB.Service;
  yield* db.query(
    Query.delete(OplogTables.recordings).pipe(
      Query.where(Query.eq(OplogTables.recordings.path, path)),
      Query.returning(OplogTables.recordings.columns),
    ),
  );
});

const decodeRecordedAt = Schema.decodeEffect(Schema.DateTimeUtcFromString);

const decode = Effect.fn("AudioMemoRepo.decode")(function* (row: Row) {
  return {
    ...row,
    recordedAt: yield* decodeRecordedAt(row.recordedAt),
    intent: yield* AudioMemoIntent.decode(row.intent),
  };
});

function select(filter: Filter, order: "asc" | "desc") {
  return recordingSelect.pipe(
    Query.from(OplogTables.recordings),
    Query.where(where(filter)),
    Query.orderBy(OplogTables.recordings.recordedAt, order),
  );
}

function where(filter: Filter) {
  return Query.andAll([
    ...(filter.path === undefined ? [] : [Query.eq(OplogTables.recordings.path, filter.path)]),
    ...(filter.state === undefined
      ? []
      : [Query.in(OplogTables.recordings.state, ...filter.state)]),
  ]);
}

const recordingSelect: ReturnType<typeof Query.select<typeof OplogTables.recordings.columns>> =
  Query.select(OplogTables.recordings.columns);

export type Row = Query.ResultRow<typeof recordingSelect>;

export * as AudioMemoRepo from "./repo";
