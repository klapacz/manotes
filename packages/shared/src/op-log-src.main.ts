import { Effect, Layer } from "effect";
import { OpGraph } from "./op-graph";
import { OpLogSrc } from "./op-log-src.service";
import { OpRepo } from "./oplog/op.repo";

export const layer = Layer.effect(
  OpLogSrc.Service,
  Effect.gen(function* () {
    const ops = yield* OpRepo.Service;
    const graph = yield* OpGraph.Service;
    const branchId = OpGraph.mainBranchId;

    return OpLogSrc.Service.of({
      create: (input) => graph.edit({ ...input, branchId }),
      getMaxLocalSeq: () => ops.getMaxLocalSeq({ branchId }),
      visibleEdits: (range) => graph.visibleEdits({ ...range, branchId }),
      streamBatchMaxLocalSeq: (batch) => ops.getBatchMaxLocalSeq({ ...batch, branchId }).stream,
    });
  }),
).pipe(Layer.provide([OpRepo.Service.layer, OpGraph.Service.layer]));

export * as OpLogSrcMain from "./op-log-src.main";
