import { GraphBackup } from "@manotes/shared/graph-backup/service";
import { BrowserCrypto } from "@effect/platform-browser";
import { Effect, Layer, References } from "effect";
import { ClientBranch } from "@manotes/shared/client-branch.service";
import { GraphSyncConfiguration } from "@manotes/shared/graph-sync/config";
import { FileSyncCheckpointRepo } from "../file-sync-checkpoint.repo";
import { GraphWorkerClient } from "../graph-worker.client";
import { BrowserExtensionTabRecordService } from "../browser-extension/tab-record/service";
import { BranchLayer } from "./branch-layer";
import { SessionService } from "./session/service";
import { GraphSyncSessionWatcher } from "./graph-sync-session-watcher";
import { GraphRtLock } from "./graph-rt-lock";
import { GraphDatabase } from "./graph-database";

export type SetupOpts = {
  localGraphId: string;
  displayName: string;
  graphSyncConfig: GraphSyncConfiguration.GraphSyncConfig;
  sessionService: Effect.Success<typeof SessionService.Service>;
};

export const make = (opts: SetupOpts) => {
  return Layer.unwrap(
    Effect.gen(function* () {
      yield* GraphRtLock.acquireShared(opts.localGraphId);

      const graphSyncConfigLayer = Layer.succeed(
        GraphSyncConfiguration.Config,
        GraphSyncConfiguration.Config.of(opts.graphSyncConfig),
      );

      const sessionServiceLayer = Layer.succeed(SessionService.Service, opts.sessionService);

      return Layer.mergeAll(
        ClientBranch.Service.layer,
        GraphBackup.Service.layer,
        FileSyncCheckpointRepo.Service.layer,
        BrowserExtensionTabRecordService.Service.layer,
        GraphWorkerClient.Service.layer,
        GraphSyncSessionWatcher.Service.layer,
        Layer.succeed(References.MinimumLogLevel, "Debug"),
      ).pipe(
        Layer.provideMerge(BranchLayer.main),
        Layer.provideMerge(graphSyncConfigLayer),
        Layer.provideMerge(GraphDatabase.layer(opts)),
        Layer.provideMerge(sessionServiceLayer),
      );
    }),
  ).pipe(Layer.provideMerge(BrowserCrypto.layer));
};

export type Services = Layer.Success<ReturnType<typeof make>>;

export type Error = Layer.Error<ReturnType<typeof make>>;

export * as GraphLayer from "./graph-layer";
