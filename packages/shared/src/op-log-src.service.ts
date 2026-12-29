import type * as Model from "@manotes/model";
import { Context, type Effect } from "effect";
import type { EffectDB } from "./effect-db";
import type { OpGraph } from "./op-graph";
import type { OplogTables } from "./oplog.tables";

export type Range = {
  readonly recordId?: Model.RecordId;
  readonly afterLocalSeq: number;
  readonly upToLocalSeq: number;
};

export type Batch = {
  readonly afterLocalSeq: number;
  readonly limit: number;
};

type Graph = typeof OpGraph.Service.Service;

type VisibleRecordOpsError = Effect.Error<ReturnType<Graph["visibleRecordOps"]>>;

export type Source = {
  readonly getMaxLocalSeq: () => EffectDB.ReadResult<number>;
  readonly visibleRecordOps: (
    range: Range,
  ) => Effect.Effect<ReadonlyArray<OplogTables.RecordOp>, VisibleRecordOpsError>;
  readonly streamBatchMaxLocalSeq: (batch: Batch) => EffectDB.ReadResult<number>["stream"];
};

export class Service extends Context.Service<Service, Source>()("OpLogSrc.Service") {}

export * as OpLogSrc from "./op-log-src.service";
