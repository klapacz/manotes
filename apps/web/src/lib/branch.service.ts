import { Attrs } from "@manotes/shared/attrs.service";
import { ClientBranch } from "@manotes/shared/client-branch.service";
import { DB } from "@manotes/shared/db.service";
import { MaterializationCheckpointRepo } from "@manotes/shared/materialization-checkpoint.repo";
import { BacklinkService } from "@manotes/shared/materializer/backlink/service";
import { Materializer } from "@manotes/shared/materializer.service";
import { PropDef } from "@manotes/shared/prop-def.service";
import { RecordRepo } from "@manotes/shared/record.repo";
import type { RecordSchema } from "@manotes/shared/record.schema";
import { RuleRecord } from "@manotes/shared/rule-record.service";
import { SqliteWasmClient } from "@manotes/sql-sqlite-wasm/sqlite-client";
import { Context, Effect, Layer } from "effect";
import { customAlphabet } from "nanoid";
import { MAIN_BRANCH, branchSqlLayer } from "./db/sql-live";

export interface Branch {
  readonly name: string;
  readonly draft: ClientBranch.Fork;
}

export class Service extends Context.Service<Service>()("BranchService.Service", {
  make: Effect.gen(function* () {
    const config = yield* DB.Config;
    const clientBranches = yield* ClientBranch.Service;
    const mainSqlite = yield* SqliteWasmClient.SqliteClient;

    const fork = Effect.fn("BranchService.fork")(function* (clientId: RecordSchema.Id) {
      const name = `b_${generateBranchId()}`;
      yield* mainSqlite.branch.fork(MAIN_BRANCH, name);

      // Capture the oplog after copying main so the fork's checkpoint cannot be ahead.
      const draft = yield* clientBranches
        .fork(clientId)
        .pipe(Effect.onError(() => mainSqlite.branch.remove(name).pipe(Effect.ignore)));

      return { name, draft } satisfies Branch;
    });

    const open = Effect.fn("BranchService.open")(function* (branch: Branch) {
      const sqlLayer = branchSqlLayer(branch.name).pipe(
        Layer.provide(Layer.succeed(DB.Config, config)),
      );

      const branchLayer = Layer.mergeAll(
        DB.Service.layer,
        RecordRepo.Service.layer,
        Attrs.Service.layer,
        PropDef.Service.layer,
        RuleRecord.Service.layer,
        BacklinkService.Service.layer,
        MaterializationCheckpointRepo.Service.layer,
        Materializer.Service.layer,
      ).pipe(Layer.provideMerge(branch.draft.layer), Layer.provideMerge(sqlLayer));

      const context = yield* Layer.buildWithMemoMap(
        branchLayer,
        yield* Layer.makeMemoMap,
        yield* Effect.scope,
      );

      const materializer = Context.get(context, Materializer.Service);
      yield* materializer.catchUp();

      return context;
    });

    const publish = Effect.fn("BranchService.publish")(function* (branch: Branch) {
      yield* branch.draft.publish();

      yield* mainSqlite.branch.remove(branch.name).pipe(
        Effect.catchCause((cause) => {
          return Effect.logWarning(`Failed to remove published branch ${branch.name}`, cause);
        }),
      );
    });

    const discard = Effect.fn("BranchService.discard")(function* (branch: Branch) {
      yield* mainSqlite.branch.remove(branch.name);
    });

    return {
      fork,
      open,
      publish,
      discard,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(ClientBranch.Service.layer),
  );
}

const generateBranchId = customAlphabet(
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
  21,
);

export * as BranchService from "./branch.service";
