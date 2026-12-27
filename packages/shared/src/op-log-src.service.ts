import { Context, type Effect } from "effect";
import type { EffectDB } from "./effect-db";
import type { OpGraph } from "./op-graph";
import type { OplogTables } from "./oplog.tables";
import type { RecordSchema } from "./record.schema";

export type Create = Omit<OplogTables.NewEditInput, "branchId">;

export type Range = {
  readonly recordId?: RecordSchema.Id;
  readonly afterLocalSeq: number;
  readonly upToLocalSeq: number;
};

export type Batch = {
  readonly afterLocalSeq: number;
  readonly limit: number;
};

type Graph = typeof OpGraph.Service.Service;

type CreateError = Effect.Error<ReturnType<Graph["edit"]>>;

type VisibleEditsError = Effect.Error<ReturnType<Graph["visibleEdits"]>>;

export type Source = {
  readonly create: (input: Create) => Effect.Effect<OplogTables.EditOp, CreateError>;
  readonly getMaxLocalSeq: () => EffectDB.ReadResult<number>;
  readonly visibleEdits: (
    range: Range,
  ) => Effect.Effect<ReadonlyArray<OplogTables.EditOp>, VisibleEditsError>;
  readonly streamBatchMaxLocalSeq: (batch: Batch) => EffectDB.ReadResult<number>["stream"];
};

export class Service extends Context.Service<Service, Source>()("OpLogSrc.Service") {}

export * as OpLogSrc from "./op-log-src.service";
