import { Effect, Array, Order } from "effect";
import { SqlClient } from "effect/sql";
import { GraphSyncMessages } from "@manotes/shared/graph-sync/contract/messages";
import { GraphSyncOpSchema } from "./schema.ts";
import type { NonEmptyReadonlyArray } from "effect/Array";

export const migrate = Effect.gen(function* () {
  const sql = (yield* SqlClient.SqlClient).withoutTransforms();

  yield* sql`
    CREATE TABLE IF NOT EXISTS events (
      commitSeq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      streamRef BLOB NOT NULL,
      payload BLOB NOT NULL,
      createdAt TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS events_stream_ref_idx
    ON events (streamRef, commitSeq)
  `;
});

export const getLastCommitSeq = Effect.fn("GraphSyncRepo.getLastCommitSeq")(function* () {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<{ maxCommitSeq: number }>`
      SELECT COALESCE(MAX(commitSeq), 0) AS maxCommitSeq
      FROM events
    `;

  return rows[0]?.maxCommitSeq ?? 0;
});

export const getOpsBetweenSeq = Effect.fn("GraphSyncRepo.getOpsBetweenSeq")(function* (filter: {
  afterSeq: number;
  upToCommitSeq: number;
}) {
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<GraphSyncOpSchema.RawRecord>`
    SELECT commitSeq, id, streamRef, payload, createdAt
    FROM events
    WHERE commitSeq > ${filter.afterSeq} AND commitSeq <= ${filter.upToCommitSeq}
    ORDER BY commitSeq ASC
  `;

  return yield* GraphSyncOpSchema.decodeArray(rows);
});

export const insertOps = Effect.fn("GraphSyncRepo.insertOps")(function* (
  ops: NonEmptyReadonlyArray<GraphSyncMessages.PendingOp>,
) {
  const newOps = yield* GraphSyncOpSchema.encodeCreateRecords(ops);
  const sql = yield* SqlClient.SqlClient;

  const rows = yield* sql<GraphSyncOpSchema.RawRecord>`
    INSERT INTO events ${sql.insert(newOps)}
    RETURNING commitSeq, id, streamRef, payload, createdAt
  `;

  if (!Array.isReadonlyArrayNonEmpty(rows)) {
    return yield* Effect.die(new Error("Non-empty insert returned no rows"));
  }

  const committed = yield* GraphSyncOpSchema.decodeNonEmptyArray(rows);

  // `INSERT ... RETURNING` does not guarantee row order, but every sync batch
  // we emit must be ordered by ascending `commitSeq` to satisfy the protocol.
  return Array.sort(committed, OrderOpByCommitSeq);
});

const OrderOpByCommitSeq = Order.mapInput(
  Order.Number,
  (op: GraphSyncMessages.CommittedOp) => op.commitSeq,
);

export * as GraphSyncRepo from "./repo.ts";
