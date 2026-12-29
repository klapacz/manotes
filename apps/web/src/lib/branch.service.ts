import type * as Model from "@manotes/model";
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
import { Context, Effect, Layer } from "effect";
import { SqlLive } from "./db/sql-live";

export class Service extends Context.Service<Service>()("BranchService.Service", {
  make: Effect.gen(function* () {
    const config = yield* DB.Config;
    const clientBranches = yield* ClientBranch.Service;
    const mainSqlite = yield* SqliteWasmClient.SqliteClient;

    const mainContext =
      yield* Effect.context<Effect.Services<ReturnType<typeof ExecuteApi.makeMainApi>>>();

    const main = (access: Model.TargetFilter) => {
      return ExecuteApi.makeMainApi(access).pipe(Effect.provideContext(mainContext));
    };

    const forkSql = SqlLive.forkScoped().pipe(
      Effect.provideService(DB.Config, config),
      Effect.provideService(SqliteWasmClient.SqliteClient, mainSqlite),
    );

    const open = Effect.fn("BranchService.open")(function* (input: {
      readonly clientId: Model.RecordId;
      readonly access: Model.TargetFilter;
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

      const api = yield* ExecuteApi.makeApi(input.access).pipe(Effect.provideContext(context));

      return { api, publish: draft.publish };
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

export * as BranchService from "./branch.service";
