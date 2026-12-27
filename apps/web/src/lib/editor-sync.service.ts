import { RecordSchema } from "@manotes/shared/record.schema";
import { Chunk, Data, Deferred, Effect, Layer, pipe, Queue, Context, Stream } from "effect";
import * as Y from "yjs";
import { ySyncPluginKey } from "y-prosemirror";
import { OpLogWriter } from "@manotes/shared/op-log-writer.service";
import { OpLog } from "@manotes/shared/op-log.service";
import { Array, DateTime, Option } from "effect";
import { RecordRepo } from "@manotes/shared/record.repo";
import { RecordCache } from "./record-cache.service";
import { streamDebounceNoDrop } from "./stream-debounce-no-drop";

const REMOTE_ORIGIN = Symbol("remote");

type EditorUpdateOrigin = typeof REMOTE_ORIGIN | typeof ySyncPluginKey | Y.UndoManager | null;

type EditorUpdateListener = (
  update: Uint8Array<ArrayBufferLike>,
  origin: EditorUpdateOrigin,
) => void;

class OutcomingUpdateCtx extends Data.Class<{
  update: Uint8Array<ArrayBufferLike>;
  origin: EditorUpdateOrigin;
}> {}

export type SetupInput = { recordId: RecordSchema.Id };

export class Service extends Context.Service<Service>()("EditorSyncService.Service", {
  make: Effect.gen(function* () {
    const log = yield* OpLog.Service;
    const writer = yield* Effect.serviceOption(OpLogWriter.Service);
    const recordRepo = yield* RecordRepo.Service;
    const recordCache = yield* RecordCache.Service;

    const applyMaterializedYUpdate = Effect.fn("applyMaterializedYUpdate")(function* (
      doc: Y.Doc,
      materializedYUpdate: RecordRepo.MaterializedYUpdate,
    ) {
      if (materializedYUpdate === null) return;

      yield* Effect.sync(() => Y.applyUpdate(doc, materializedYUpdate, REMOTE_ORIGIN));
    });

    const applyIncomingUpdates = Effect.fn("applyIncomingUpdates")(function* (
      doc: Y.Doc,
      recordId: RecordSchema.Id,
      initialLastKnownLocalSeq: number,
    ) {
      const updates = log.streamUpdatesForRecord({
        recordId,
        afterLocalSeq: initialLastKnownLocalSeq,
      });

      yield* updates.pipe(
        Stream.flattenIterable,
        Stream.runForEach((event) => {
          return Effect.sync(() => Y.applyUpdate(doc, event.payload, REMOTE_ORIGIN));
        }),
      );
    });

    const persistChunk = Effect.fn("persistChunk")(function* (
      writer: OpLogWriter.Writer,
      recordId: RecordSchema.Id,
      chunk: Chunk.NonEmptyChunk<OutcomingUpdateCtx>,
    ) {
      const allUpdateCtxs = Chunk.toArray(chunk);

      yield* Effect.log("Saving updates, count:", allUpdateCtxs.length);

      const merged = Y.mergeUpdates(
        pipe(
          allUpdateCtxs,
          Array.map((updateCtx) => updateCtx.update),
        ),
      );

      yield* writer.create({
        payload: merged,
        createdAt: yield* DateTime.now,
        recordId: recordId,
      });
    });

    const saveOutcomingUpdates = Effect.fn("saveOutcomingUpdates")(function* (
      doc: Y.Doc,
      recordId: RecordSchema.Id,
    ) {
      if (Option.isNone(writer)) return;

      const persist = (chunk: Chunk.NonEmptyChunk<OutcomingUpdateCtx>) => {
        return persistChunk(writer.value, recordId, chunk);
      };

      yield* Stream.callback<OutcomingUpdateCtx>((queue) => {
        return Effect.sync(() => {
          const listener: EditorUpdateListener = (update, origin) => {
            Queue.offerUnsafe(queue, new OutcomingUpdateCtx({ update, origin }));
          };

          doc.on("update", listener);

          return pipe(
            Effect.sync(() => doc.off("update", listener)),
            Effect.andThen(Queue.end(queue)),
          );
        });
      }).pipe(
        Stream.filter((updateCtx) => updateCtx.origin !== REMOTE_ORIGIN),
        streamDebounceNoDrop("1 second", (remaining) => {
          return persist(remaining).pipe(Effect.orDie);
        }),
        Stream.runForEach(persist),
      );
    });

    const setupDoc = Effect.fn("EditorSyncService.setupDoc")(
      function* (doc: Y.Doc, input: SetupInput, ready: Deferred.Deferred<void>) {
        // The boot payload is read atomically once; events drive the doc afterwards.
        const initial = pipe(
          yield* recordRepo.findBootById(input.recordId),
          Option.getOrElse(RecordRepo.bootResultEmpty),
        );

        // Prime the cache before the content applies (which mounts the
        // backlink node views): they resolve their labels instantly from the
        // seed and keep updating reactively. Boot never waits on label
        // queries.
        yield* recordCache.prime(initial.backlinks);

        yield* Effect.all(
          [
            Effect.gen(function* () {
              yield* applyMaterializedYUpdate(doc, initial.record.materializedYUpdate);
              yield* Deferred.succeed(ready, void 0);

              yield* applyIncomingUpdates(doc, input.recordId, initial.record.lastEventLocalSeq);
            }),
            saveOutcomingUpdates(doc, input.recordId),
          ],
          { concurrency: "unbounded" },
        );
      },
      (effect, _doc, input) => effect.pipe(Effect.annotateLogs({ recordId: input.recordId })),
    );

    return {
      setupDoc,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(RecordRepo.Service.layer),
    Layer.provide(RecordCache.Service.layer),
  );
}

export * as EditorSyncService from "./editor-sync.service";
