import { RecordSchema } from "./record.schema";
import { Array, DateTime, Effect, Layer, Option, pipe, Record, Context, Stream } from "effect";
import * as Y from "yjs";
import { DB } from "./db.service";
import type { OplogTables } from "./oplog.tables";
import { EventLog } from "./event-log.service";
import { MaterializationCheckpointRepo } from "./materialization-checkpoint.repo";
import { BacklinkService } from "./materializer/backlink/service";
import { MaterializerAttrs } from "./materializer/attrs.service";
import { RecordRepo } from "./record.repo";
import { RecordDoc } from "./record/doc";
import { ProsemirrorMaterializer } from "./prosemirror-materializer.utils";

const LIVE_BATCH_SIZE = 100;

// Catch-up drains a fixed backlog (backup imports, CLI, script reads) where many
// events often interleave across the same records. A larger batch groups those
// updates so each record materializes once per batch instead of once per 100
// events, avoiding hundreds of intermediate commits and COW page amplification.
// Live `start()` stays at 100 for incremental responsiveness.
const CATCH_UP_BATCH_SIZE = 10_000;

export class Service extends Context.Service<Service>()("Materializer.Service", {
  make: Effect.gen(function* () {
    const db = yield* DB.Service;
    const eventLog = yield* EventLog.Service;
    const recordRepo = yield* RecordRepo.Service;
    const backlinkService = yield* BacklinkService.Service;
    const attrsService = yield* MaterializerAttrs.Service;
    const checkpointRepo = yield* MaterializationCheckpointRepo.Service;

    const materialize = Effect.fnUntraced(function* (input: {
      readonly record: RecordRepo.Record | undefined;
      readonly edits: ReadonlyArray<OplogTables.EditOp>;
      readonly upToLocalSeq: number;
    }) {
      if (!Array.isReadonlyArrayNonEmpty(input.edits)) return;

      const recordId = input.edits[0].recordId;

      const yDoc = yield* applyMaterializationUpdates(
        input.record?.materializedYUpdate ?? null,
        input.edits,
      );

      const materialized = buildMaterializedRecordFields({ yDoc });
      const timestamps = timestampBounds(input.edits, input.record);

      const fields = {
        title: materialized.title,
        content: materialized.content,
        text: materialized.text,
        materializedYUpdate: materialized.materializedYUpdate,
        createdAt: timestamps.createdAt,
        updatedAt: timestamps.updatedAt,
        lastEventLocalSeq: input.upToLocalSeq,
      };

      if (input.record) {
        yield* recordRepo.updateById(recordId, fields);
      } else {
        yield* recordRepo.create({ id: recordId, ...fields });
      }

      yield* backlinkService.replaceForSourceRecord({
        sourceId: recordId,
        content: materialized.content,
      });
      yield* attrsService.materialize({ recordId, yDoc });
    });

    const materializeRecordUpTo = Effect.fn("MaterializerService.materializeRecordUpTo")(
      function* (input: { recordId: RecordSchema.Id; upToLocalSeq: number }) {
        const existing = yield* recordRepo.findById(input.recordId);
        const record = Option.getOrUndefined(existing);
        const afterLocalSeq = record?.lastEventLocalSeq ?? 0;

        if (afterLocalSeq >= input.upToLocalSeq) return;

        const edits = yield* eventLog.visibleEdits({
          recordId: input.recordId,
          afterLocalSeq,
          upToLocalSeq: input.upToLocalSeq,
        });

        yield* materialize({ record, edits, upToLocalSeq: input.upToLocalSeq });
      },
    );

    const processNextBatch = Effect.fn("MaterializerService.processNextBatch")(function* (
      afterLocalSeq: number,
      batchSize: number,
    ) {
      const maxLocalSeq = yield* eventLog.streamBatchMaxLocalSeq({
        afterLocalSeq,
        limit: batchSize,
      });

      const next = yield* maxLocalSeq.pipe(
        Stream.filter((seq) => seq > afterLocalSeq),
        Stream.runHead,
      );

      if (Option.isNone(next)) {
        return yield* Effect.fail(new Error("Operation stream ended while materializing main."));
      }

      // Checkpoint the operation that made the edits visible, even for an empty merge.
      const upToLocalSeq = next.value;
      const edits = yield* eventLog.visibleEdits({ afterLocalSeq, upToLocalSeq });

      const groups = pipe(
        edits,
        Array.groupBy((edit) => edit.recordId),
        Record.values,
      );

      yield* db.transaction(
        Effect.gen(function* () {
          yield* Effect.forEach(
            groups,
            Effect.fnUntraced(function* (group) {
              const recordId = group[0].recordId;
              const existing = yield* recordRepo.findById(recordId);
              const record = Option.getOrUndefined(existing);
              const recordSeq = record?.lastEventLocalSeq ?? 0;

              if (recordSeq >= upToLocalSeq) return;

              // A script already applied part of this batch. Resume at the record's cursor.
              if (recordSeq > afterLocalSeq) {
                return yield* materializeRecordUpTo({ recordId, upToLocalSeq });
              }

              yield* materialize({ record, edits: group, upToLocalSeq });
            }),
            { concurrency: 1, discard: true },
          );

          yield* checkpointRepo.setLastAppliedLocalSeq(upToLocalSeq);
        }),
      );

      yield* Effect.logInfo(`Processed ${edits.length} edits through operation ${upToLocalSeq}`);

      return upToLocalSeq;
    });

    // The CLI drains the backlog observed at entry, then returns to write Markdown.
    // A batch may include newer events, but later writes do not extend the target.
    const catchUp = Effect.fn("MaterializerService.catchUp")(function* () {
      let lastAppliedLocalSeq = yield* checkpointRepo.getLastAppliedLocalSeq();
      const targetLocalSeq = yield* eventLog.getMaxLocalSeq();
      yield* Effect.logInfo(
        `Catching up materializer from global cursor ${lastAppliedLocalSeq} to ${targetLocalSeq}`,
      );

      while (lastAppliedLocalSeq < targetLocalSeq) {
        lastAppliedLocalSeq = yield* processNextBatch(lastAppliedLocalSeq, CATCH_UP_BATCH_SIZE);
      }
    });

    // The app worker keeps following events instead of stopping after catch-up.
    const start = Effect.fn("MaterializerService.start")(function* () {
      let lastAppliedLocalSeq = yield* checkpointRepo.getLastAppliedLocalSeq();
      yield* Effect.logInfo(`Starting materializer at global cursor ${lastAppliedLocalSeq}`);

      while (true) {
        lastAppliedLocalSeq = yield* processNextBatch(lastAppliedLocalSeq, LIVE_BATCH_SIZE);
      }
    });

    return {
      catchUp,
      start,
      // Callers saving an event can update the record and backlinks in the same transaction.
      materializeRecordUpTo,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(DB.Service.layer),
    Layer.provide(RecordRepo.Service.layer),
    Layer.provide(BacklinkService.Service.layer),
    Layer.provide(MaterializerAttrs.Service.layer),
    Layer.provide(MaterializationCheckpointRepo.Service.layer),
  );
}

const applyMaterializationUpdates = Effect.fn("MaterializerService.applyMaterializationUpdates")(
  function* (
    baseSnapshot: Uint8Array<ArrayBufferLike> | null,
    events: ReadonlyArray<{ payload: Uint8Array<ArrayBufferLike> }>,
  ) {
    const { doc: yDoc } = RecordDoc.make();

    if (baseSnapshot !== null) yield* Effect.sync(() => Y.applyUpdate(yDoc, baseSnapshot));

    yield* Effect.forEach(events, (event) => Effect.sync(() => Y.applyUpdate(yDoc, event.payload)));

    return yDoc;
  },
);

function buildMaterializedRecordFields({ yDoc }: { yDoc: Y.Doc }) {
  const materializedYUpdate = Y.encodeStateAsUpdate(yDoc);
  const content = ProsemirrorMaterializer.yDocToNodeJSON({ yDoc });
  const extractedTitle = ProsemirrorMaterializer.findFirstH1Text(content);
  const title = extractedTitle.length > 0 ? extractedTitle : null;

  return {
    title,
    content,
    text: ProsemirrorMaterializer.extractText(content),
    materializedYUpdate,
  };
}

function timestampBounds(
  events: Array.NonEmptyReadonlyArray<{ readonly createdAt: DateTime.Utc }>,
  existing?: { readonly createdAt: DateTime.Utc; readonly updatedAt: DateTime.Utc },
) {
  const first = Array.headNonEmpty(events).createdAt;
  const initial = existing ?? { createdAt: first, updatedAt: first };

  return Array.reduce(events, initial, (bounds, event) => ({
    createdAt: DateTime.min(bounds.createdAt, event.createdAt),
    updatedAt: DateTime.max(bounds.updatedAt, event.createdAt),
  }));
}

export * as Materializer from "./materializer.service";
