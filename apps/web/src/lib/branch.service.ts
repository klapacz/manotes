import type { McpRelay } from "@manotes/api/mcp/relay";
import * as Model from "@manotes/model";
import { Attrs } from "@manotes/shared/attrs.service";
import { ClientBranch } from "@manotes/shared/client-branch.service";
import { DB } from "@manotes/shared/db.service";
import { ExecuteApi } from "@manotes/shared/execute-api";
import { MaterializationCheckpointRepo } from "@manotes/shared/materialization-checkpoint.repo";
import { BacklinkService } from "@manotes/shared/materializer/backlink/service";
import { Materializer } from "@manotes/shared/materializer.service";
import { PropDef } from "@manotes/shared/prop-def.service";
import { RecordRepo } from "@manotes/shared/record.repo";
import { RuleRecord } from "@manotes/shared/rule-record.service";
import { SqliteWasmClient } from "@manotes/sql-sqlite-wasm/sqlite-client";
import { Array, Bytes, Context, Effect, Layer, Predicate } from "effect";
import { nanoid } from "nanoid";
import { RecordFiles } from "./record-files";
import { FileContent } from "./file-content";
import { SqlLive } from "./db/sql-live";

export class Service extends Context.Service<Service>()("BranchService.Service", {
  make: Effect.gen(function* () {
    const config = yield* DB.Config;
    const clientBranches = yield* ClientBranch.Service;
    const mainSqlite = yield* SqliteWasmClient.SqliteClient;

    const mainContext =
      yield* Effect.context<Effect.Services<ReturnType<typeof ExecuteApi.makeMainApi>>>();

    const readStoredFile = Effect.fn("BranchService.readStoredFile")(function* (
      recordId: Model.RecordId,
    ) {
      const bytes = yield* RecordFiles.readBytes(recordId).pipe(
        Effect.provideService(DB.Config, config),
      );

      if (Bytes.Equivalence(bytes, FileContent.missing)) {
        return yield* new RecordFiles.MissingFile({ recordId });
      }

      return bytes;
    });

    const main = Effect.fn("BranchService.main")(function* (access: Model.TargetFilter) {
      const api = yield* ExecuteApi.makeMainApi(access).pipe(Effect.provideContext(mainContext));

      return { api, readFile: readStoredFile };
    });

    const forkSql = SqlLive.forkScoped().pipe(
      Effect.provideService(DB.Config, config),
      Effect.provideService(SqliteWasmClient.SqliteClient, mainSqlite),
    );

    const open = Effect.fn("BranchService.open")(function* (input: {
      readonly clientId: Model.RecordId;
      readonly access: Model.TargetFilter;
      readonly uploads?: ReadonlyArray<McpRelay.Upload>;
    }) {
      // Capture the oplog after copying main so the fork's checkpoint cannot be ahead.
      const sql = yield* forkSql;
      const draft = yield* clientBranches.fork(input.clientId);

      const branchLayer = Layer.mergeAll(
        DB.Service.layer,
        RecordRepo.Service.layer,
        Attrs.Service.layer,
        PropDef.Service.layer,
        RuleRecord.Service.layer,
        BacklinkService.Service.layer,
        MaterializationCheckpointRepo.Service.layer,
        Materializer.Service.layer,
      ).pipe(Layer.provideMerge(draft.layer), Layer.provideMerge(sql));

      const context = yield* Layer.buildWithMemoMap(
        branchLayer,
        yield* Layer.makeMemoMap,
        yield* Effect.scope,
      );

      const materializer = Context.get(context, Materializer.Service);
      yield* materializer.catchUp();

      const uploads = Array.map(input.uploads ?? [], (file) => ({
        ...file,
        recordId: Model.RecordId.make(nanoid()),
      }));

      const api = yield* ExecuteApi.makeApi(input.access, uploads).pipe(
        Effect.provideContext(context),
      );

      const readFile = (recordId: Model.RecordId) => {
        const upload = uploads.find((file) => file.recordId === recordId);

        return upload ? Effect.succeed(upload.bytes) : readStoredFile(recordId);
      };

      const publish = Effect.fn("BranchService.publish")(function* () {
        const pending = yield* draft
          .preparePublish(input.access)
          .pipe(Effect.provideContext(context));

        for (const upload of uploads) {
          const used = Array.some(pending.writes, (op) => {
            return Predicate.isTagged(op, "upload") && op.recordId === upload.recordId;
          });

          if (!used) continue;

          yield* RecordFiles.restore(upload.recordId, upload.bytes).pipe(
            Effect.provideService(DB.Config, config),
          );
        }

        yield* pending.publish;
      });

      return { api, readFile, publish };
    });

    return { main, open };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide([
      ClientBranch.Service.layer,
      MaterializationCheckpointRepo.Service.layer,
      RecordRepo.Service.layer,
      PropDef.Service.layer,
      RuleRecord.Service.layer,
    ]),
  );
}

export type Branch = Effect.Success<ReturnType<(typeof Service.Service)["main" | "open"]>>;

export * as BranchService from "./branch.service";
