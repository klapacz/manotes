import * as Model from "@manotes/model";
import { OpLogSrcBuffered } from "@manotes/shared/op-log-src.buffered";
import { OplogTables } from "@manotes/shared/oplog.tables";
import { RecordRepo } from "@manotes/shared/record.repo";
import { Deferred, Effect, Layer, Option, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect, it, vi } from "vite-plus/test";
import * as Y from "yjs";
import { EditorSyncService } from "./editor-sync.service";
import { RecordCache } from "./record-cache.service";

it("only saves editor updates when the branch provides a writer", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const buffered = yield* OpLogSrcBuffered.make({
        branchId: OplogTables.BranchId.make("client:alpha"),
        base: {
          visibleRecordOps: () => Effect.succeed([]),
          streamBatchMaxLocalSeq: () => Stream.empty,
        },
        baseLocalSeq: 0,
        draftOps: [],
      });

      const preview = yield* EditorSyncService.Service.make.pipe(Effect.provide(buffered.readOnly));
      const draft = yield* EditorSyncService.Service.make.pipe(Effect.provide(buffered.writable));

      const edit = Effect.fnUntraced(function* (sync: typeof draft, id: string) {
        const doc = yield* Effect.acquireRelease(
          Effect.sync(() => new Y.Doc()),
          (doc) => Effect.sync(() => doc.destroy()),
        );

        const ready = yield* Deferred.make<void>();
        const recordId = Model.RecordId.make(id);

        yield* sync.setupDoc(doc, { recordId }, ready).pipe(Effect.forkScoped);
        yield* Deferred.await(ready);
        // Let the outgoing subscription start before the first local edit.
        yield* TestClock.adjust("0 millis");
        doc.getText().insert(0, "Edit");
      });

      yield* edit(preview, "preview");
      yield* edit(draft, "draft");
      yield* TestClock.adjust("2 seconds");

      const writes = yield* buffered.pendingWrites;
      expect(writes.map((write) => write.recordId)).toEqual(["draft"]);
    }).pipe(
      Effect.scoped,
      Effect.provide([
        Layer.mock(RecordRepo.Service)({
          findBootById: () => Effect.succeed(Option.none()),
          findAllNotes: vi.fn(),
          listStreamRecords: vi.fn(),
          listViewRecords: vi.fn(),
          findPreview: vi.fn(),
          searchPreview: vi.fn(),
        }),
        Layer.mock(RecordCache.Service)({ prime: () => Effect.void }),
        TestClock.layer(),
      ]),
    ),
  );
});
