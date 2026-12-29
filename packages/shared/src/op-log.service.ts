import type * as Model from "@manotes/model";
import { Array, Context, Effect, Layer, Order, Stream } from "effect";
import { OpLogSrcMain } from "./op-log-src.main";
import { OpLogSrc } from "./op-log-src.service";
import type { OplogTables } from "./oplog.tables";

export class Service extends Context.Service<Service>()("OpLog.Service", {
  make: Effect.gen(function* () {
    const source = yield* OpLogSrc.Service;

    const allVisibleRecordOps = Effect.fnUntraced(function* (recordId?: Model.RecordId) {
      const upToLocalSeq = yield* source.getMaxLocalSeq().exec;

      return yield* source.visibleRecordOps({ recordId, afterLocalSeq: 0, upToLocalSeq });
    });

    const streamUpdatesForRecord = (input: {
      readonly recordId: Model.RecordId;
      readonly afterLocalSeq: number;
    }) => {
      const maxLocalSeq = source.getMaxLocalSeq().stream;

      // A merge advances the cursor even when every op it reveals has an older localSeq.
      return maxLocalSeq.pipe(
        Stream.filter((seq) => seq >= input.afterLocalSeq),
        Stream.mapAccumEffect(
          () => input.afterLocalSeq,
          Effect.fnUntraced(function* (afterLocalSeq, upToLocalSeq) {
            const ops = yield* source.visibleRecordOps({
              recordId: input.recordId,
              afterLocalSeq,
              upToLocalSeq,
            });

            return [upToLocalSeq, [ops]] as const;
          }),
        ),
        Stream.withSpan("OpLog.streamUpdatesForRecord"),
      );
    };

    const streamForRecord = (recordId: Model.RecordId) => {
      const updates = streamUpdatesForRecord({ recordId, afterLocalSeq: 0 });

      // Revisions use original operation order, even when a merge reveals an older operation.
      return updates.pipe(
        Stream.mapAccum(
          () => Array.empty<OplogTables.RecordOp>(),
          (history, ops) => {
            if (ops.length === 0) return [history, [history]] as const;

            const next = Array.sortWith(
              Array.appendAll(history, ops),
              (op: OplogTables.RecordOp) => op.localSeq,
              Order.Number,
            );

            return [next, [next]] as const;
          },
        ),
        Stream.changes,
        Stream.withSpan("OpLog.streamForRecord"),
      );
    };

    return { ...source, allVisibleRecordOps, streamUpdatesForRecord, streamForRecord };
  }),
}) {
  // Main and buffered sources can share a memo map. Each needs its own log.
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.fresh);
}

export const main = Service.layer.pipe(Layer.provide(OpLogSrcMain.layer));

export * as OpLog from "./op-log.service";
