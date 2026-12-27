import { Layer } from "effect";
import type { SecureRandom } from "effect/crypto";
import { Attrs } from "@manotes/shared/attrs.service";
import { EnumOptionRepo } from "@manotes/shared/enum-option.repo";
import { MaterializationCheckpointRepo } from "@manotes/shared/materialization-checkpoint.repo";
import { BacklinkService } from "@manotes/shared/materializer/backlink/service";
import { OpLog } from "@manotes/shared/op-log.service";
import { PresetRecordRepo } from "@manotes/shared/preset-record.repo";
import { PropDef } from "@manotes/shared/prop-def.service";
import { RecordRepo } from "@manotes/shared/record.repo";
import { RuleRecord } from "@manotes/shared/rule-record.service";
import { LiveDoc } from "../live-doc.service";
import { MaterializedEventService } from "../materialized-event.service";
import { RecordCache } from "../record-cache.service";
import { RecordStreamCache } from "../record-stream-cache.service";

export const main = Layer.mergeAll(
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
  LiveDoc.Service.layer,
).pipe(Layer.provideMerge(OpLog.Service.layer));

// Creating a client record also needs the graph's random source for its key.
export type Services = Layer.Success<typeof main> | SecureRandom.SecureRandom;

export * as BranchRuntime from "./branch-runtime";
