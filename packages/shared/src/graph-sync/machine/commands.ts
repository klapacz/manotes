/**
 * Implements machine side effects like log updates and socket writes.
 */
import { Effect, Option } from "effect";
import { GraphSyncMessages } from "../contract/messages";
import { GraphSyncOpLog } from "../op-log.service";
import { GraphSyncContext } from "../context";
import { MachineContext } from "./context";
import type { NonEmptyReadonlyArray } from "effect/Array";

/**
 * Applies committed batches in order through the shared local oplog.
 */
export const applyOpsFromMessages = Effect.fn("GraphSyncMachineCommands.applyOpsFromMessages")(
  function* (
    messages: ReadonlyArray<{
      ops: NonEmptyReadonlyArray<GraphSyncMessages.CommittedOp>;
    }>,
  ) {
    const syncLog = yield* GraphSyncOpLog.Service;
    yield* Effect.forEach(
      messages,
      Effect.fnUntraced(function* (message) {
        yield* syncLog.applyCommittedOps(message.ops);
      }),
      { discard: true },
    );
  },
);

export const ensureLastCommitSeqEquals = Effect.fn(
  "GraphSyncMachineCommands.ensureLastCommitSeqEquals",
)(function* (expected: number) {
  const syncLog = yield* GraphSyncOpLog.Service;
  yield* syncLog.ensureLastCommitSeqEquals(expected);
});

export const sendConnect = Effect.fn("GraphSyncMachineCommands.sendConnect")(function* () {
  const context = yield* MachineContext.GraphSyncMachineContext;
  const sync = yield* GraphSyncContext.Context;
  const syncLog = yield* GraphSyncOpLog.Service;
  const lastCommitSeq = yield* syncLog.getLastCommitSeq();

  yield* context.write(
    new GraphSyncMessages.Connect({
      graphId: sync.graphId,
      lastCommitSeq,
    }),
  );

  yield* Effect.logInfo("Sent connect to graph sync server", {
    graphId: sync.graphId,
    lastCommitSeq,
  });
});

/**
 * Re-reads pending local rows and sends at most one commit batch.
 *
 * The machine relies on the returned flag to decide whether it should stay
 * `Ready` or move into the single in-flight `Committing` phase.
 */
export const sendPendingCommit = Effect.fn("GraphSyncMachineCommands.sendPendingCommit")(
  function* () {
    const context = yield* MachineContext.GraphSyncMachineContext;
    const syncLog = yield* GraphSyncOpLog.Service;
    const pendingCommit = yield* syncLog.getPendingCommit();

    if (Option.isNone(pendingCommit)) return { didSendCommit: false };

    yield* context.write(
      new GraphSyncMessages.Commit({
        baseCommitSeq: pendingCommit.value.baseCommitSeq,
        ops: pendingCommit.value.ops,
      }),
    );

    return { didSendCommit: true };
  },
);

export * as GraphSyncMachineCommands from "./commands";
