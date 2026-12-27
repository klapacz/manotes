import { Array, Boolean, Context, Effect, Layer, Order, Stream, SubscriptionRef } from "effect";
import { Oplog } from "./oplog";
import { OpRepo } from "./oplog/op.repo";
import { OplogTables } from "./oplog.tables";
import { RecordSchema } from "./record.schema";

type Create = Omit<OplogTables.NewEditInput, "branchId">;

const makeMain = Effect.gen(function* () {
  const ops = yield* OpRepo.Service;
  const oplog = yield* Oplog.Service;
  const branchId = Oplog.mainBranchId;

  const create = (input: Create) => oplog.edit({ ...input, branchId });
  const getMaxLocalSeq = () => ops.getMaxLocalSeq({ branchId });

  const visibleEdits = (range: {
    readonly recordId?: RecordSchema.Id;
    readonly afterLocalSeq: number;
    readonly upToLocalSeq: number;
  }) => oplog.visibleEdits({ ...range, branchId });

  const streamBatchMaxLocalSeq = (batch: {
    readonly afterLocalSeq: number;
    readonly limit: number;
  }) => ops.getBatchMaxLocalSeq({ ...batch, branchId }).stream;

  return { create, getMaxLocalSeq, visibleEdits, streamBatchMaxLocalSeq };
});

type Source = Effect.Success<typeof makeMain>;

export class Service extends Context.Service<Service>()("EventLog.Service", {
  make: makeMain.pipe(Effect.map(withRecordStreams)),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide([OpRepo.Service.layer, Oplog.Service.layer]),
  );
}

export type Buffered = {
  readonly layer: Layer.Layer<Service>;
  readonly pendingWrites: Effect.Effect<ReadonlyArray<OplogTables.EditOp>>;
};

export const makeBuffered = Effect.fn("EventLog.makeBuffered")(function* (input: {
  readonly base: Source;
  readonly branchId: OplogTables.BranchId;
  readonly baseLocalSeq: number;
  readonly draftEdits: ReadonlyArray<OplogTables.EditOp>;
}): Effect.fn.Return<Buffered> {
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

  const getMaxLocalSeq: Source["getMaxLocalSeq"] = () => ({
    exec: pendingWrites.pipe(
      Effect.map(position),
      Effect.withSpan("EventLog.buffered.getMaxLocalSeq.exec"),
    ),
    stream: SubscriptionRef.changes(buffer).pipe(
      Stream.map(position),
      Stream.withSpan("EventLog.buffered.getMaxLocalSeq.stream"),
    ),
  });

  const create: Source["create"] = Effect.fn("EventLog.buffered.create")(function* (event) {
    const op = yield* OplogTables.NewEdit.makeEffect({ ...event, branchId: input.branchId });

    return yield* SubscriptionRef.modify(buffer, (writes) => {
      const created = { ...op, localSeq: draftEndLocalSeq + writes.length + 1 };

      return [created, Array.append(writes, created)];
    });
  });

  const visibleEdits: Source["visibleEdits"] = Effect.fn("EventLog.buffered.visibleEdits")(
    function* (range) {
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
    },
  );

  const streamBatchMaxLocalSeq: Source["streamBatchMaxLocalSeq"] = (batch) => {
    const trace = Stream.withSpan("EventLog.buffered.streamBatchMaxLocalSeq");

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

  return {
    layer: Layer.succeed(
      Service,
      withRecordStreams({
        create,
        getMaxLocalSeq,
        visibleEdits,
        streamBatchMaxLocalSeq,
      }),
    ),
    pendingWrites,
  };
});

function withRecordStreams(source: Source) {
  const allVisibleEdits = Effect.fnUntraced(function* (recordId?: RecordSchema.Id) {
    return yield* source.visibleEdits({
      recordId,
      afterLocalSeq: 0,
      upToLocalSeq: yield* source.getMaxLocalSeq().exec,
    });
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
      Stream.withSpan("EventLog.streamUpdatesForRecord"),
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
      Stream.withSpan("EventLog.streamForRecord"),
    );
  };

  return { ...source, allVisibleEdits, streamUpdatesForRecord, streamForRecord };
}

export * as EventLog from "./event-log.service";
