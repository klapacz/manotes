import { Array, Context, Effect, Layer, Order, Stream } from "effect";
import { OpLogSrcMain } from "./op-log-src.main";
import { OpLogSrc } from "./op-log-src.service";
import type { OplogTables } from "./oplog.tables";
import type { RecordSchema } from "./record.schema";

export class Service extends Context.Service<Service>()("OpLog.Service", {
  make: Effect.gen(function* () {
    const source = yield* OpLogSrc.Service;

    const allVisibleEdits = Effect.fnUntraced(function* (recordId?: RecordSchema.Id) {
      const upToLocalSeq = yield* source.getMaxLocalSeq().exec;

      return yield* source.visibleEdits({ recordId, afterLocalSeq: 0, upToLocalSeq });
    });

    const streamUpdatesForRecord = (input: {
      readonly recordId: RecordSchema.Id;
      readonly afterLocalSeq: number;
    }) => {
      const maxLocalSeq = source.getMaxLocalSeq().stream;

      // A merge advances the cursor even when every edit it reveals has an older localSeq.
      return maxLocalSeq.pipe(
        Stream.filter((seq) => seq >= input.afterLocalSeq),
        Stream.mapAccumEffect(
          () => input.afterLocalSeq,
          Effect.fnUntraced(function* (afterLocalSeq, upToLocalSeq) {
            const edits = yield* source.visibleEdits({
              recordId: input.recordId,
              afterLocalSeq,
              upToLocalSeq,
            });

            return [upToLocalSeq, [edits]] as const;
          }),
        ),
        Stream.withSpan("OpLog.streamUpdatesForRecord"),
      );
    };

    const streamForRecord = (recordId: RecordSchema.Id) => {
      const updates = streamUpdatesForRecord({ recordId, afterLocalSeq: 0 });

      // Revisions use original edit order, even when a merge reveals an older edit.
      return updates.pipe(
        Stream.mapAccum(
          () => Array.empty<OplogTables.EditOp>(),
          (history, edits) => {
            if (edits.length === 0) return [history, [history]] as const;

            const next = Array.sortWith(
              Array.appendAll(history, edits),
              (edit: OplogTables.EditOp) => edit.localSeq,
              Order.Number,
            );

            return [next, [next]] as const;
          },
        ),
        Stream.changes,
        Stream.withSpan("OpLog.streamForRecord"),
      );
    };

    return { ...source, allVisibleEdits, streamUpdatesForRecord, streamForRecord };
  }),
}) {
  // Main and buffered sources can share a memo map. Each needs its own log.
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.fresh);
}

export const main = Service.layer.pipe(Layer.provide(OpLogSrcMain.layer));

export * as OpLog from "./op-log.service";
