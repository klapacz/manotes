import * as Model from "@manotes/model";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { DB } from "@manotes/shared/db.service";
import { GraphBackup } from "@manotes/shared/graph-backup/service";
import { GraphBackupSchema } from "@manotes/shared/graph-backup/schema";
import { Materializer } from "@manotes/shared/materializer.service";
import { PresetRecordRepo } from "@manotes/shared/preset-record.repo";
import { RecordRepo } from "@manotes/shared/record.repo";
import { StreamSettings } from "@manotes/shared/record/stream-settings";
import { Effect, Layer, Option, Stream } from "effect";
import { Reactivity } from "effect/reactivity";
import { expect, it } from "vite-plus/test";
import { ENTRIES, PAGES } from "../scripts/demo-content";
import { bundle } from "../scripts/generate-demo-graph";
import { NodeTestRuntime } from "./node-runtime";

it("imports untitled Notes and titled Pages presets with Notes as default", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const file = yield* GraphBackupSchema.encodeFile(bundle);
      const imported = yield* GraphBackupSchema.decodeFile(file);
      const backups = yield* GraphBackup.Service;
      yield* backups.restore(imported, NodeTestRuntime.unexpectedFile);
      yield* (yield* Materializer.Service).catchUp();

      const repo = yield* PresetRecordRepo.Service;
      const defs = repo.listDefs();
      const presets = yield* defs.exec;
      expect(yield* Stream.runHead(defs.stream)).toEqual(Option.some(presets));
      expect(presets.map(({ title }) => title)).toEqual(["Notes", "Pages"]);
      expect(Option.getOrThrow(PresetRecordRepo.findDefault(presets)).title).toBe("Notes");

      const records = yield* RecordRepo.Service;
      const notes = presets.find(({ title }) => title === "Notes")!;
      const pages = presets.find(({ title }) => title === "Pages")!;
      expect(notes.preset_filter).toEqual([
        ...StreamSettings.defaultFilter,
        Model.makeFilterExpr.cmp({ val: ["title", "exists", false] }),
      ]);
      expect(pages.preset_default).toBe(false);

      const noteRows = yield* records.list({ filter: notes.preset_filter });
      expect(noteRows).toHaveLength(ENTRIES.length);
      expect(noteRows.every(({ _tag, title }) => _tag === "note" && title === null)).toBe(true);

      const pageRows = yield* records.list({ filter: pages.preset_filter });
      expect(pageRows).toHaveLength(Object.keys(PAGES).length);
      expect(pageRows.map(({ title }) => title)).toEqual(
        expect.arrayContaining(Object.values(PAGES).map(({ title }) => title)),
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(PresetRecordRepo.Service.layer, GraphBackup.Service.layer).pipe(
          Layer.provideMerge(NodeTestRuntime.runtimeLayer),
        ),
      ),
      Effect.provideService(DB.Config, {
        localGraphId: "demo-test",
        databasePath: ":memory:",
        oplogDatabasePath: ":memory:",
      }),
      Effect.provide(NodeServices.layer),
      Effect.provide(NodeCrypto.layer),
      Effect.provide(Reactivity.layer),
      Effect.scoped,
    ),
  );
});
