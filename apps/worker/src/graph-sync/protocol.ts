import { Array, Data, Effect, Match } from "effect";
import type { SqlError } from "effect/sql";
import { MAX_OPS_PER_COMMIT, MAX_OPS_PER_REPLAY } from "@manotes/shared/graph-sync/contract/limits";
import { GraphSyncMessages } from "@manotes/shared/graph-sync/contract/messages";
import { GraphSyncErrors } from "./errors.ts";
import { GraphSyncRepo } from "./repo.ts";

export class ResponsePlan extends Data.TaggedClass("ResponsePlan")<{
  reply: ReadonlyArray<GraphSyncMessages.ServerMessage>;
  broadcast: ReadonlyArray<GraphSyncMessages.ServerMessage>;
}> {}

class ExecutionPlan<E, R> extends Data.TaggedClass("ExecutionPlan")<{
  effect: Effect.Effect<ResponsePlan, E, R>;
  runSerialized: boolean;
}> {}

// Server-side protocol entrypoint: either bootstrap a reconnecting client
// with the missing committed suffix, or reconcile a new commit attempt over
// opaque encrypted operation payloads keyed by stable stream references.
export function getExecutionPlan(message: GraphSyncMessages.SyncClientMessage) {
  return Match.value(message).pipe(
    Match.tag("Commit", (message) => {
      return new ExecutionPlan({
        effect: handleCommit(message),
        // Serialize commits at the Durable Object boundary. The underlying
        // SQLite work is local, but the commit pipeline runs through Effect
        // and may gain async boundaries over time. This keeps ordering
        // explicit without introducing a custom in-memory queue yet.
        runSerialized: true,
      });
    }),
    Match.tag("Connect", (message) => {
      return new ExecutionPlan({
        effect: handleConnect(message),
        runSerialized: false,
      });
    }),
    Match.exhaustive,
  );
}

const handleConnect = Effect.fn("GraphSyncProtocol.handleConnect")(function* (
  message: GraphSyncMessages.Connect,
) {
  // `lastCommitSeq` is the client's derived contiguous prefix cursor from the
  // ADR. We replay everything strictly after it, or just acknowledge that the
  // client is already caught up.
  //
  // TODO(graph-sync): Validate `message.graphId` against the graph identity
  // selected by the router / Durable Object binding. Right now the routed DO
  // chooses the graph, but this field is otherwise ignored on the server.
  const maxCommitSeq = yield* GraphSyncRepo.getLastCommitSeq();

  const ops = yield* GraphSyncRepo.getOpsBetweenSeq({
    afterSeq: message.lastCommitSeq,
    upToCommitSeq: maxCommitSeq,
  });

  yield* Effect.log("Fetched operations for replay", {
    afterSeq: message.lastCommitSeq,
    upToCommitSeq: maxCommitSeq,
    opsLength: ops.length,
  });

  return createReplayOrDoneResponsePlan(ops, maxCommitSeq);
});

const handleCommit = Effect.fn("GraphSyncProtocol.handleCommit")(function* (
  message: GraphSyncMessages.Commit,
) {
  const maxCommitSeq = yield* GraphSyncRepo.getLastCommitSeq();

  if (message.baseCommitSeq > maxCommitSeq) {
    return yield* new GraphSyncErrors.ProtocolViolationError({
      reason: "Client baseCommitSeq is ahead of server tip",
    });
  }

  if (message.baseCommitSeq < maxCommitSeq) {
    // Replay is always a suffix of the authoritative log starting just after
    // the client's last known contiguous commit.
    const missing = yield* GraphSyncRepo.getOpsBetweenSeq({
      afterSeq: message.baseCommitSeq,
      upToCommitSeq: maxCommitSeq,
    });

    return createReplayOrDoneResponsePlan(missing, maxCommitSeq);
  }

  if (message.ops.length > MAX_OPS_PER_COMMIT) {
    return yield* new GraphSyncErrors.ProtocolViolationError({
      reason: `Commit exceeds max batch size of ${MAX_OPS_PER_COMMIT} operations`,
    });
  }

  const committed = yield* GraphSyncRepo.insertOps(message.ops).pipe(
    Effect.catchTag("SqlError", (error) => Effect.fail(remapCommitInsertSqlError(error))),
  );

  return new ResponsePlan({
    reply: [new GraphSyncMessages.CommitAck({ ops: committed })],
    broadcast: [new GraphSyncMessages.Committed({ ops: committed })],
  });
});

function createReplayOrDoneResponsePlan(
  ops: ReadonlyArray<GraphSyncMessages.CommittedOp>,
  upToCommitSeq: number,
) {
  // `Replay` is optional data; `ReplayDone` is the protocol boundary that tells
  // the client the catch-up cycle is complete and which tip it reached.
  // Operations are chunked to keep each WebSocket frame under Cloudflare's size
  // limits. The client state machine already handles multiple `Replay` messages.
  const replayMessages = Array.chunksOf(ops, MAX_OPS_PER_REPLAY).map(
    (chunk) => new GraphSyncMessages.Replay({ ops: chunk }),
  );

  return new ResponsePlan({
    reply: [...replayMessages, new GraphSyncMessages.ReplayDone({ upToCommitSeq })],
    broadcast: [],
  });
}

//
// Helpers
//

function remapCommitInsertSqlError(error: SqlError.SqlError) {
  // TODO: This should catch the sqlite unique-index failure for `events.id`,
  // but we have not verified that the driver consistently exposes the error
  // message in `cause` yet. Keep this path covered by follow-up testing.
  if (isOpIdUniquenessSqlError(error.cause)) {
    return new GraphSyncErrors.ProtocolViolationError({
      reason: "Commit contains an already-committed operation ID",
    });
  }

  return error;
}

// Driver causes are opaque; keep the existing message-based fallback.
// oxlint-disable-next-line anti-slop/no-unknown-parameters
function isOpIdUniquenessSqlError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);

  return message.includes("UNIQUE constraint failed") && message.includes("events.id");
}

export * as GraphSyncProtocol from "./protocol.ts";
