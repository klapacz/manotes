import { Effect, Layer } from "effect";
import { OpGraph } from "./op-graph";
import { OpLogSrc } from "./op-log-src.service";
import { OpRepo } from "./oplog/op.repo";

export const layer = Layer.effect(
  OpLogSrc.Service,
  Effect.gen(function* () {
    const opRepo = yield* OpRepo.Service;
    const graph = yield* OpGraph.Service;
    const branchId = OpGraph.mainBranchId;

    return OpLogSrc.Service.of({
      getMaxLocalSeq: () => opRepo.getMaxLocalSeq({ branchId }),
      visibleRecordOps: (range) => graph.visibleRecordOps({ ...range, branchId }),
      streamBatchMaxLocalSeq: (batch) => opRepo.getBatchMaxLocalSeq({ ...batch, branchId }).stream,
    });
  }),
).pipe(Layer.provide([OpRepo.Service.layer, OpGraph.Service.layer]));

export * as OpLogSrcMain from "./op-log-src.main";
