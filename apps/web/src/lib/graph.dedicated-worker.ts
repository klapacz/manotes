import { AudioMemoWorker } from "./audio-memo/worker";
import { BranchService } from "./branch.service";
import { ScriptRelay } from "./script/relay";
import { BrowserCrypto, BrowserRuntime, BrowserWorkerRunner } from "@effect/platform-browser";
import { Socket } from "effect/socket";
import { Effect, Layer, References, Stream, SubscriptionRef } from "effect";
import { RpcGroup, RpcServer, RpcWorker } from "effect/rpc";
import { Attrs } from "@manotes/shared/attrs.service";
import { ClientRecordRepo } from "@manotes/shared/client-record.repo";
import { DB } from "@manotes/shared/db.service";
import { EventLog } from "@manotes/shared/event-log.service";
import { OplogDB } from "@manotes/shared/oplog-db.service";
import { EventRepo } from "@manotes/shared/event.repo";
import { MaterializationCheckpointRepo } from "@manotes/shared/materialization-checkpoint.repo";
import { MaterializedEventService } from "./materialized-event.service";
import { BacklinkService } from "@manotes/shared/materializer/backlink/service";
import { Materializer } from "@manotes/shared/materializer.service";
import { PropDef } from "@manotes/shared/prop-def.service";
import { RecordRepo } from "@manotes/shared/record.repo";
import { RuleRecord } from "@manotes/shared/rule-record.service";
import { GraphSync } from "@manotes/shared/graph-sync/service";
import { GraphSyncContext } from "@manotes/shared/graph-sync/context";
import { GraphSyncEncryption } from "@manotes/shared/graph-sync/encryption/service";
import { GraphSyncEventLog } from "@manotes/shared/graph-sync/event-log.service";
import { GraphDedicatedRpc, GraphDedicatedInitialMessage } from "./graph.worker-rpc";
import { SyncStatusCloud, SyncStatusLocal } from "@manotes/shared/graph-sync/status.schema";
import { GraphSyncStatus } from "@manotes/shared/graph-sync/status";
import { GraphRuntimeDBResolution } from "./graph-access/graph-runtime/db-resolution";
import { OplogSqlLive, SqlLive } from "./db/sql-live";
import { GraphSyncConfiguration } from "@manotes/shared/graph-sync/config";

const bootstrapEffect = Effect.gen(function* () {
  // Build the bootstrap layers (WorkerRunner on `self`) using the Layer.unwrap
  // build scope. This prevents the scope from closing after receiving the initial
  // message — in v4, BrowserWorkerRunner cleanup calls self.close() which would
  // terminate the worker.
  const bootstrapServices = yield* Layer.buildWithScope(
    RpcServer.layerProtocolWorkerRunner.pipe(Layer.provide(BrowserWorkerRunner.layer)),
    yield* Effect.scope,
  );

  const { port, localGraphId, graphSyncConfig } = yield* RpcWorker.initialMessage(
    GraphDedicatedInitialMessage,
  ).pipe(Effect.provideContext(bootstrapServices));

  yield* Effect.annotateLogsScoped({ worker: "dedicated", localGraphId });
  yield* Effect.logInfo("Received port");

  // Build the service layer for the RPC server
  const serviceLayer = buildServiceLayer({
    localGraphId,
    graphSyncConfig,
  });

  // Return a layer so WorkerRunner keeps it alive in its internal scope.
  // Layer.fresh forces a new MemoMap so that RpcServer.layerProtocolWorkerRunner
  // is built fresh here (backed by the MessagePort) rather than reusing the
  // memoized bootstrap instance (backed by `self`).
  return Layer.fresh(
    RpcServer.layer(GraphDedicatedRpc).pipe(
      Layer.provide(makeRpcHandler(localGraphId, graphSyncConfig)),
      Layer.provide(RpcServer.layerProtocolWorkerRunner),
      // Listen on the transferred MessagePort instead of self.
      Layer.provide(BrowserWorkerRunner.layerMessagePort(port)),
      Layer.provide(serviceLayer),
      Layer.orDie,
    ),
  );
});

// Bootstrap runner - receives MessagePort via initial message and installs
// the RPC server layer into the serialized runner context.
const BootstrapRunner = Layer.unwrap(bootstrapEffect);

BrowserRuntime.runMain(
  Effect.scoped(Layer.launch(BootstrapRunner)).pipe(
    Effect.provide(BrowserCrypto.layer),
    Effect.tapCause((error) => {
      return Effect.logError("Dedicated worker fatal error", error);
    }),
  ),
);

type Handlers = RpcGroup.HandlersFrom<RpcGroup.Rpcs<typeof GraphDedicatedRpc>>;

/** RPC handler layer with graph-scoped materialization logic. */
function makeRpcHandler(
  localGraphId: string,
  graphSyncConfig: GraphSyncConfiguration.GraphSyncConfig,
) {
  return GraphDedicatedRpc.toLayer(
    Effect.gen(function* () {
      yield* Effect.logInfo("RPC handler started");

      const materializer = yield* Materializer.Service;

      yield* materializer.start().pipe(
        Effect.catchCause((cause) => Effect.logError("Materializer failed", cause)),
        Effect.forkScoped,
      );

      const audioMemos = yield* AudioMemoWorker.make();
      const removeAudioMemo = ({ path }: { path: string }) => audioMemos.remove(path);

      if (graphSyncConfig.mode === "cloud") {
        const syncStatusRef = yield* SubscriptionRef.make(
          new SyncStatusCloud({
            mode: "cloud",
            syncState: "Disconnected",
            hasPending: false,
          }),
        );

        const graphSyncLayer = Layer.mergeAll(
          GraphSyncEncryption.Service.layer,
          GraphSyncEventLog.Service.layer,
          GraphSync.Service.layer,
        ).pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              ScriptRelay.layer,
              Layer.succeed(
                GraphSyncContext.Context,
                GraphSyncContext.Context.of({
                  graphId: graphSyncConfig.graphId,
                  graphKey: graphSyncConfig.graphKey,
                }),
              ),
              Layer.succeed(GraphSyncStatus.Ref, syncStatusRef),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const graphSync = yield* GraphSync.Service;

          yield* graphSync.start().pipe(
            Effect.catchCause((cause) => Effect.logError("Graph sync failed", cause)),
            Effect.forkScoped,
          );
        }).pipe(Effect.provide(graphSyncLayer));

        return {
          removeAudioMemo,
          audioMemoStatusStream: () => audioMemos.statusStream,
          placeholder: Effect.fn("DedicatedWorker.placeholder")(function* () {
            yield* Effect.logInfo("Placeholder RPC invoked");
          }),
          syncStatusStream: () => SubscriptionRef.changes(syncStatusRef),
        } satisfies Handlers;
      }

      return {
        removeAudioMemo,
        audioMemoStatusStream: () => audioMemos.statusStream,
        placeholder: Effect.fn("DedicatedWorker.placeholder")(function* () {
          yield* Effect.logInfo("Placeholder RPC invoked");
        }),
        syncStatusStream: () => {
          return Stream.make(new SyncStatusLocal({ mode: "local" })).pipe(
            Stream.concat(Stream.never),
          );
        },
      } satisfies Handlers;
    }).pipe(Effect.annotateLogs({ worker: "dedicated", localGraphId })),
  );
}

// TODO: reuse services building between dedicated workers and main thread
/** Builds the service layer for a specific graph. */
function buildServiceLayer(opts: {
  localGraphId: string;
  graphSyncConfig: GraphSyncConfiguration.GraphSyncConfig;
}) {
  const ConfigLayer = Layer.succeed(
    DB.Config,
    DB.Config.of({
      localGraphId: opts.localGraphId,
      databasePath: GraphRuntimeDBResolution.getPath(opts.localGraphId),
      oplogDatabasePath: GraphRuntimeDBResolution.getOplogPath(opts.localGraphId),
    }),
  );

  const DBWithConfigLayer = Layer.mergeAll(SqlLive, OplogSqlLive).pipe(
    Layer.provideMerge(ConfigLayer),
  );

  const GraphSyncConfigLayer = Layer.succeed(
    GraphSyncConfiguration.Config,
    GraphSyncConfiguration.Config.of(opts.graphSyncConfig),
  );

  return Layer.mergeAll(
    DB.Service.layer,
    OplogDB.Service.layer,
    EventRepo.Service.layer,
    RecordRepo.Service.layer,
    Attrs.Service.layer,
    ClientRecordRepo.Service.layer,
    PropDef.Service.layer,
    RuleRecord.Service.layer,
    BacklinkService.Service.layer,
    MaterializationCheckpointRepo.Service.layer,
    MaterializedEventService.Service.layer,
    Materializer.Service.layer,
    BranchService.Service.layer,
    Socket.layerWebSocketConstructorGlobal,
    Layer.succeed(References.MinimumLogLevel, "Debug"),
  ).pipe(
    // Keep DB.Config, SqlClients, and EventLog in the final layer output
    // because downstream effects read them directly after build.
    Layer.provide(GraphSyncConfigLayer),
    Layer.provideMerge(EventLog.Service.layer),
    Layer.provideMerge(DBWithConfigLayer),
  );
}
