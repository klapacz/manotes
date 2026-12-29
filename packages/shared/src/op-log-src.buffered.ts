import { Array, Boolean, Effect, Layer, Stream, SubscriptionRef } from "effect";
import { OpLog } from "./op-log.service";
import { OpLogWriter } from "./op-log-writer.service";
import { OpLogSrc } from "./op-log-src.service";
import { OplogTables } from "./oplog.tables";

export const make = Effect.fn("OpLogSrcBuffered.make")(function* (input: {
  readonly base: Pick<OpLogSrc.Source, "visibleEdits" | "streamBatchMaxLocalSeq">;
  readonly branchId: OplogTables.BranchId;
  readonly baseLocalSeq: number;
  readonly draftEdits: ReadonlyArray<OplogTables.RecordOp>;
}) {
  const baseLocalSeq = input.baseLocalSeq;

  // Only the temporary projection sees these positions. Draft edits can predate main's checkpoint.
  const draft = Array.map(input.draftEdits, (edit, index) => ({
    ...edit,
    localSeq: baseLocalSeq + index + 1,
  }));

  const draftEndLocalSeq = baseLocalSeq + draft.length;
  const buffer = yield* SubscriptionRef.make<ReadonlyArray<OplogTables.RecordOp>>([]);
  const pendingWrites = SubscriptionRef.get(buffer);

  const position = (writes: ReadonlyArray<OplogTables.RecordOp>) => {
    return draftEndLocalSeq + writes.length;
  };

  const getMaxLocalSeq = () => ({
    exec: pendingWrites.pipe(
      Effect.map(position),
      Effect.withSpan("OpLogSrcBuffered.getMaxLocalSeq.exec"),
    ),
    stream: SubscriptionRef.changes(buffer).pipe(
      Stream.map(position),
      Stream.withSpan("OpLogSrcBuffered.getMaxLocalSeq.stream"),
    ),
  });

  const append = <Op extends OplogTables.RecordOp>(makeOp: (localSeq: number) => Op) => {
    return SubscriptionRef.modify(buffer, (writes) => {
      const created = makeOp(position(writes) + 1);

      return [created, Array.append(writes, created)];
    });
  };

  const edit = Effect.fn("OpLogSrcBuffered.edit")(function* (fields: OpLogWriter.Input) {
    const op = yield* OplogTables.NewEdit.makeEffect({ ...fields, branchId: input.branchId });

    return yield* append((localSeq) => ({ ...op, localSeq }));
  });

  const upload = Effect.fn("OpLogSrcBuffered.upload")(function* (fields: OpLogWriter.Input) {
    const op = yield* OplogTables.NewUpload.makeEffect({ ...fields, branchId: input.branchId });

    return yield* append((localSeq) => ({ ...op, localSeq }));
  });

  const visibleEdits = Effect.fn("OpLogSrcBuffered.visibleEdits")(function* (
    range: OpLogSrc.Range,
  ) {
    const baseEdits = yield* Boolean.match(range.afterLocalSeq < baseLocalSeq, {
      onFalse: () => Effect.succeed(Array.empty<OplogTables.RecordOp>()),
      onTrue: () => {
        return input.base.visibleEdits({
          recordId: range.recordId,
          afterLocalSeq: range.afterLocalSeq,
          upToLocalSeq: Math.min(range.upToLocalSeq, baseLocalSeq),
        });
      },
    });

    if (range.upToLocalSeq <= baseLocalSeq) return baseEdits;

    const matches = (edit: OplogTables.RecordOp) => {
      return (
        (range.recordId === undefined || edit.recordId === range.recordId) &&
        edit.localSeq > range.afterLocalSeq &&
        edit.localSeq <= range.upToLocalSeq
      );
    };

    const writes = yield* pendingWrites;
    const newEdits = Array.filter(writes, matches);

    if (range.afterLocalSeq >= draftEndLocalSeq) return newEdits;

    const draftEdits = Array.filter(draft, matches);

    return Array.flatten([baseEdits, draftEdits, newEdits]);
  });

  const streamBatchMaxLocalSeq = (batch: OpLogSrc.Batch) => {
    const trace = Stream.withSpan("OpLogSrcBuffered.streamBatchMaxLocalSeq");

    // Finish replaying main up to the fork before reading the draft.
    if (batch.afterLocalSeq < baseLocalSeq) {
      const mainSeq = input.base.streamBatchMaxLocalSeq(batch);

      return mainSeq.pipe(
        Stream.map((seq) => Math.min(seq, baseLocalSeq)),
        trace,
      );
    }

    const maxLocalSeq = getMaxLocalSeq().stream;
    const batchEnd = batch.afterLocalSeq + batch.limit;

    return maxLocalSeq.pipe(
      Stream.map((seq) => Math.min(seq, batchEnd)),
      Stream.changes,
      trace,
    );
  };

  const source = Layer.succeed(OpLogSrc.Service, {
    getMaxLocalSeq,
    visibleEdits,
    streamBatchMaxLocalSeq,
  });

  const writer = Layer.succeed(OpLogWriter.Service, { edit, upload });

  const readOnly = OpLog.Service.layer.pipe(Layer.provide(source));
  const writable = Layer.merge(readOnly, writer);

  return { readOnly, writable, pendingWrites };
});

export * as OpLogSrcBuffered from "./op-log-src.buffered";
