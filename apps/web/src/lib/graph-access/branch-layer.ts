import { Layer } from "effect";
import type { SecureRandom } from "effect/crypto";
import { Attrs } from "@manotes/shared/attrs.service";
import type { DB } from "@manotes/shared/db.service";
import { EnumOptionRepo } from "@manotes/shared/enum-option.repo";
import { MaterializationCheckpointRepo } from "@manotes/shared/materialization-checkpoint.repo";
import { Materializer } from "@manotes/shared/materializer.service";
import { BacklinkService } from "@manotes/shared/materializer/backlink/service";
import { OpLogWriter } from "@manotes/shared/op-log-writer.service";
import { OpLog } from "@manotes/shared/op-log.service";
import { PresetRecordRepo } from "@manotes/shared/preset-record.repo";
import { PropDef } from "@manotes/shared/prop-def.service";
import { RecordRepo } from "@manotes/shared/record.repo";
import { RuleRecord } from "@manotes/shared/rule-record.service";
import { LiveDoc } from "../live-doc.service";
import { MaterializedOpService } from "../materialized-op.service";
import { RecordCache } from "../record-cache.service";
import { RecordStreamCache } from "../record-stream-cache.service";

const services = Layer.mergeAll(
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
  MaterializedOpService.Service.layer,
  LiveDoc.Service.layer,
);

export const main = services.pipe(Layer.provideMerge([OpLog.main, OpLogWriter.main]));

export function makePreview(log: Layer.Layer<OpLog.Service>) {
  return Layer.merge(services, Materializer.Service.layer).pipe(Layer.provideMerge(log));
}

// Creating a client record also needs the graph's random source for its key.
export type Services =
  | Layer.Success<typeof services>
  | OpLog.Service
  | DB.Config
  | SecureRandom.SecureRandom;

export * as BranchLayer from "./branch-layer";
