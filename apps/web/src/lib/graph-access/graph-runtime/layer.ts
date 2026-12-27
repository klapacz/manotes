import { GraphBackup } from "@manotes/shared/graph-backup/service";
import { BrowserCrypto } from "@effect/platform-browser";
import { Effect, Layer, References } from "effect";
import { ClientBranch } from "@manotes/shared/client-branch.service";
import { GraphSyncConfiguration } from "@manotes/shared/graph-sync/config";
import { GraphWorkerClient } from "../../graph-worker.client";
import { BrowserExtensionTabRecordService } from "../../browser-extension/tab-record/service";
import { BranchRuntime } from "../branch-runtime";
import { SessionService } from "../session/service";
import { GraphRuntimeSyncSessionWatcher } from "./sync-session-watcher";
import { GraphRuntimeLock } from "./lock";
import { GraphDatabase } from "./database";

export type SetupOpts = {
  localGraphId: string;
  displayName: string;
  graphSyncConfig: GraphSyncConfiguration.GraphSyncConfig;
  sessionService: Effect.Success<typeof SessionService.Service>;
};

export const makeLayer = (opts: SetupOpts) => {
  return Layer.unwrap(
    Effect.gen(function* () {
      yield* GraphRuntimeLock.acquireShared(opts.localGraphId);

      const graphSyncConfigLayer = Layer.succeed(
        GraphSyncConfiguration.Config,
        GraphSyncConfiguration.Config.of(opts.graphSyncConfig),
      );

      const sessionServiceLayer = Layer.succeed(SessionService.Service, opts.sessionService);

      return Layer.mergeAll(
        ClientBranch.Service.layer,
        GraphBackup.Service.layer,
        BrowserExtensionTabRecordService.Service.layer,
        GraphWorkerClient.Service.layer,
        GraphRuntimeSyncSessionWatcher.Service.layer,
        Layer.succeed(References.MinimumLogLevel, "Debug"),
      ).pipe(
        Layer.provideMerge(BranchRuntime.main),
        Layer.provide(graphSyncConfigLayer),
        Layer.provideMerge(GraphDatabase.layer(opts)),
        Layer.provideMerge(sessionServiceLayer),
      );
    }),
  ).pipe(Layer.provideMerge(BrowserCrypto.layer));
};

export type AppLayer = ReturnType<typeof makeLayer>;

export * as GraphRuntimeLayer from "./layer";
