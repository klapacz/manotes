import { GraphBackup } from "@manotes/shared/graph-backup/service";
import { BrowserCrypto } from "@effect/platform-browser";
import { Effect, Layer, References } from "effect";
import { LiveDoc } from "../../live-doc.service";
import { ClientBranch } from "@manotes/shared/client-branch.service";
import { EventLog } from "@manotes/shared/event-log.service";
import { GraphSyncConfiguration } from "@manotes/shared/graph-sync/config";
import { GraphWorkerClient } from "../../graph-worker.client";
import { MaterializationCheckpointRepo } from "@manotes/shared/materialization-checkpoint.repo";
import { MaterializedEventService } from "../../materialized-event.service";
import { BacklinkService } from "@manotes/shared/materializer/backlink/service";
import { RecordCache } from "../../record-cache.service";
import { RecordStreamCache } from "../../record-stream-cache.service";
import { RecordRepo } from "@manotes/shared/record.repo";
import { BrowserExtensionTabRecordService } from "../../browser-extension/tab-record/service";
import { SessionService } from "../session/service";
import { GraphRuntimeSyncSessionWatcher } from "./sync-session-watcher";
import { GraphRuntimeLock } from "./lock";
import { GraphDatabase } from "./database";
import { Attrs } from "@manotes/shared/attrs.service";
import { PresetRecordRepo } from "@manotes/shared/preset-record.repo";
import { PropDef } from "@manotes/shared/prop-def.service";
import { EnumOptionRepo } from "@manotes/shared/enum-option.repo";
import { RuleRecord } from "@manotes/shared/rule-record.service";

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
        RecordRepo.Service.layer,
        Attrs.Service.layer,
        PresetRecordRepo.Service.layer,
        PropDef.Service.layer,
        EnumOptionRepo.Service.layer,
        RuleRecord.Service.layer,
        BacklinkService.Service.layer,
        RecordCache.Service.layer,
        RecordStreamCache.Service.layer,
        MaterializationCheckpointRepo.Service.layer,
        MaterializedEventService.Service.layer,
        BrowserExtensionTabRecordService.Service.layer,
        LiveDoc.Service.layer,
        GraphWorkerClient.Service.layer,
        GraphRuntimeSyncSessionWatcher.Service.layer,
        Layer.succeed(References.MinimumLogLevel, "Debug"),
      ).pipe(
        Layer.provideMerge(EventLog.Service.layer),
        Layer.provide(graphSyncConfigLayer),
        Layer.provideMerge(GraphDatabase.layer(opts)),
        Layer.provideMerge(sessionServiceLayer),
      );
    }),
  ).pipe(Layer.provideMerge(BrowserCrypto.layer));
};

export type AppLayer = ReturnType<typeof makeLayer>;

export * as GraphRuntimeLayer from "./layer";
