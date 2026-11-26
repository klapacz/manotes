import { Attrs } from "@manotes/shared/attrs.service";
import { DB } from "@manotes/shared/db.service";
import { EventRepo } from "@manotes/shared/event.repo";
import { MaterializationCheckpointRepo } from "@manotes/shared/materialization-checkpoint.repo";
import { BacklinkService } from "@manotes/shared/materializer/backlink/service";
import { Materializer } from "@manotes/shared/materializer.service";
import { PropDef } from "@manotes/shared/prop-def.service";
import { RecordRepo } from "@manotes/shared/record.repo";
import { RuleRecord } from "@manotes/shared/rule-record.service";
import { SqliteWasmClient } from "@manotes/sql-sqlite-wasm/sqlite-client";
import { Context, Effect, Layer } from "effect";
import { customAlphabet } from "nanoid";
import { BranchRepo } from "./branch.repo";
import { MAIN_BRANCH } from "./db/sql-live";

export interface Branch {
  readonly name: string;
  readonly parent: string;
  readonly baseLocalSeq: number;
}

export class Service extends Context.Service<Service>()("BranchService.Service", {
  make: Effect.gen(function* () {
    const config = yield* DB.Config;
    const db = yield* DB.Service;
    const branchRepo = yield* BranchRepo.Service;
    const eventRepo = yield* EventRepo.Service;
    const mainSqlite = yield* SqliteWasmClient.SqliteClient;

    const open = Effect.fn("BranchService.open")(function* (branchName: string) {
      const sqlLayer = SqliteWasmClient.layer({
        worker: Effect.acquireRelease(
          Effect.sync(() => {
            return new Worker(new URL("./db/worker.ts", import.meta.url), {
              type: "module",
              name: `wa-sqlite-worker-${config.localGraphId}-${branchName}`,
            });
          }),
          (worker) => Effect.sync(() => worker.terminate()),
        ),
        initMessage: { dbName: config.databasePath, branch: branchName },
        installReactivityHooks: false,
      });

      const branchLayer = Layer.mergeAll(
        DB.Service.layer,
        EventRepo.Service.layer,
        RecordRepo.Service.layer,
        Attrs.Service.layer,
        PropDef.Service.layer,
        RuleRecord.Service.layer,
        BacklinkService.Service.layer,
        MaterializationCheckpointRepo.Service.layer,
        Materializer.Service.layer,
      ).pipe(Layer.provideMerge(sqlLayer));

      return yield* Layer.buildWithMemoMap(
        branchLayer,
        yield* Layer.makeMemoMap,
        yield* Effect.scope,
      );
    });

    const fork = Effect.fn("BranchService.fork")(function* (parent: string = MAIN_BRANCH) {
      const name = `b_${generateBranchId()}`;
      yield* mainSqlite.branch.fork(parent, name);

      return yield* Effect.gen(function* () {
        const baseLocalSeq = yield* Effect.gen(function* () {
          const branchContext = yield* open(name);
          const branchEventRepo = Context.get(branchContext, EventRepo.Service);

          return yield* branchEventRepo.getMaxLocalSeq();
        }).pipe(Effect.scoped);

        const branch: Branch = { name, parent, baseLocalSeq };
        yield* branchRepo.create(branch);

        return branch;
      }).pipe(Effect.onError(() => mainSqlite.branch.remove(name).pipe(Effect.ignore)));
    });

    const publish = Effect.fn("BranchService.publish")(function* (branch: Branch) {
      const branchEvents = yield* Effect.gen(function* () {
        const branchContext = yield* open(branch.name);
        const branchEventRepo = Context.get(branchContext, EventRepo.Service);

        return yield* branchEventRepo.findAfterLocalSeq(branch.baseLocalSeq);
      }).pipe(Effect.scoped);

      yield* db.transaction(
        Effect.gen(function* () {
          for (const event of branchEvents) {
            yield* eventRepo.create({
              id: event.id,
              recordId: event.recordId,
              type: event.type,
              payload: event.payload,
              createdAt: event.createdAt,
            });
          }

          yield* branchRepo.deleteByName(branch.name);
        }),
      );

      yield* mainSqlite.branch.remove(branch.name).pipe(
        Effect.catchCause((cause) => {
          return Effect.logWarning(`Failed to remove published branch ${branch.name}`, cause);
        }),
      );
    });

    const discard = Effect.fn("BranchService.discard")(function* (branch: Branch) {
      yield* branchRepo.deleteByName(branch.name);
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
    Layer.provide(BranchRepo.Service.layer),
    Layer.provide(DB.Service.layer),
    Layer.provide(EventRepo.Service.layer),
  );
}

const generateBranchId = customAlphabet(
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
  21,
);

export * as BranchService from "./branch.service";
