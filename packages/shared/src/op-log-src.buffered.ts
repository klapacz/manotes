import { Array, Boolean, Effect, Layer, Stream, SubscriptionRef } from "effect";
import { OpLog } from "./op-log.service";
import { OpLogWriter } from "./op-log-writer.service";
import { OpLogSrc } from "./op-log-src.service";
import { OplogTables } from "./oplog.tables";

export const make = Effect.fn("OpLogSrcBuffered.make")(function* (input: {
  readonly base: Pick<OpLogSrc.Source, "visibleEdits" | "streamBatchMaxLocalSeq">;
  readonly branchId: OplogTables.BranchId;
  readonly baseLocalSeq: number;
  readonly draftEdits: ReadonlyArray<OplogTables.EditOp>;
}) {
  const baseLocalSeq = input.baseLocalSeq;

  // Only the temporary projection sees these positions. Draft edits can predate main's checkpoint.
  const draft = Array.map(input.draftEdits, (edit, index) => ({
    ...edit,
    localSeq: baseLocalSeq + index + 1,
  }));

  const draftEndLocalSeq = baseLocalSeq + draft.length;
  const buffer = yield* SubscriptionRef.make<ReadonlyArray<OplogTables.EditOp>>([]);
  const pendingWrites = SubscriptionRef.get(buffer);

  const position = (writes: ReadonlyArray<OplogTables.EditOp>) => draftEndLocalSeq + writes.length;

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

  const create = Effect.fn("OpLogSrcBuffered.create")(function* (event: OpLogWriter.Create) {
    const op = yield* OplogTables.NewEdit.makeEffect({ ...event, branchId: input.branchId });

    return yield* SubscriptionRef.modify(buffer, (writes) => {
      const created = { ...op, localSeq: draftEndLocalSeq + writes.length + 1 };

      return [created, Array.append(writes, created)];
    });
  });

  const visibleEdits = Effect.fn("OpLogSrcBuffered.visibleEdits")(function* (
    range: OpLogSrc.Range,
  ) {
    const baseEvents = yield* Boolean.match(range.afterLocalSeq < baseLocalSeq, {
      onFalse: () => Effect.succeed(Array.empty<OplogTables.EditOp>()),
      onTrue: () => {
        return input.base.visibleEdits({
          recordId: range.recordId,
          afterLocalSeq: range.afterLocalSeq,
          upToLocalSeq: Math.min(range.upToLocalSeq, baseLocalSeq),
        });
      },
    });

    if (range.upToLocalSeq <= baseLocalSeq) return baseEvents;

    const matches = (event: OplogTables.EditOp) => {
      return (
        (range.recordId === undefined || event.recordId === range.recordId) &&
        event.localSeq > range.afterLocalSeq &&
        event.localSeq <= range.upToLocalSeq
      );
    };

    const writes = yield* pendingWrites;
    const newEvents = Array.filter(writes, matches);

    if (range.afterLocalSeq >= draftEndLocalSeq) return newEvents;

    const draftEvents = Array.filter(draft, matches);

    return Array.flatten([baseEvents, draftEvents, newEvents]);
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

  const writer = Layer.succeed(OpLogWriter.Service, { create });

  const readOnly = OpLog.Service.layer.pipe(Layer.provide(source));
  const writable = Layer.merge(readOnly, writer);

  return { readOnly, writable, pendingWrites };
});

export * as OpLogSrcBuffered from "./op-log-src.buffered";
