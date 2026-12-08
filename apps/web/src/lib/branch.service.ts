import { Attrs } from "@manotes/shared/attrs.service";
import { DB } from "@manotes/shared/db.service";
import { EventLog } from "@manotes/shared/event-log.service";
import { EventRepo } from "@manotes/shared/event.repo";
import { MaterializationCheckpointRepo } from "@manotes/shared/materialization-checkpoint.repo";
import { BacklinkService } from "@manotes/shared/materializer/backlink/service";
import { Materializer } from "@manotes/shared/materializer.service";
import { OplogDB } from "@manotes/shared/oplog-db.service";
import { PropDef } from "@manotes/shared/prop-def.service";
import { RecordRepo } from "@manotes/shared/record.repo";
import { RuleRecord } from "@manotes/shared/rule-record.service";
import { SqliteWasmClient } from "@manotes/sql-sqlite-wasm/sqlite-client";
import { Context, Effect, HashMap, Layer, Option, Ref } from "effect";
import { customAlphabet } from "nanoid";
import { MAIN_BRANCH, branchSqlLayer } from "./db/sql-live";

export interface Branch {
  readonly name: string;
  readonly parent: string;
  readonly baseLocalSeq: number;
}

export class Service extends Context.Service<Service>()("BranchService.Service", {
  make: Effect.gen(function* () {
    const config = yield* DB.Config;
    const oplogDb = yield* OplogDB.Service;
    const eventRepo = yield* EventRepo.Service;
    const mainSqlite = yield* SqliteWasmClient.SqliteClient;
    const buffers = yield* makeBranchBuffers();

    const open = Effect.fn("BranchService.open")(function* (branchName: string) {
      const buffered = yield* buffers.get(branchName);

      const sqlLayer = branchSqlLayer(branchName).pipe(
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
      ).pipe(Layer.provideMerge(buffered.layer), Layer.provideMerge(sqlLayer));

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
        // Read after forking so `baseLocalSeq` is guaranteed >= the fork's checkpoint.
        const baseLocalSeq = yield* eventRepo.getMaxLocalSeq();
        const buffered = yield* EventLog.makeBuffered(eventRepo, baseLocalSeq);
        yield* buffers.set(name, buffered);

        return { name, parent, baseLocalSeq } satisfies Branch;
      }).pipe(
        Effect.onError(() => {
          return buffers
            .remove(name)
            .pipe(Effect.andThen(mainSqlite.branch.remove(name).pipe(Effect.ignore)));
        }),
      );
    });

    const publish = Effect.fn("BranchService.publish")(function* (branch: Branch) {
      const buffered = yield* buffers.get(branch.name);
      const branchEvents = yield* buffered.events;

      if (branchEvents.length > 0) {
        yield* oplogDb.transaction(
          Effect.forEach(
            branchEvents,
            (event) => {
              return eventRepo.create({
                id: event.id,
                recordId: event.recordId,
                payload: event.payload,
                createdAt: event.createdAt,
              });
            },
            { concurrency: 1, discard: true },
          ),
        );
      }

      yield* buffers.remove(branch.name);

      yield* mainSqlite.branch.remove(branch.name).pipe(
        Effect.catchCause((cause) => {
          return Effect.logWarning(`Failed to remove published branch ${branch.name}`, cause);
        }),
      );
    });

    const discard = Effect.fn("BranchService.discard")(function* (branch: Branch) {
      yield* buffers.remove(branch.name);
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
    Layer.provide(OplogDB.Service.layer),
    Layer.provide(EventRepo.Service.layer),
  );
}

const makeBranchBuffers = Effect.fn("BranchService.makeBranchBuffers")(function* () {
  const ref = yield* Ref.make(HashMap.empty<string, EventLog.Buffered>());

  const get = Effect.fn("BranchService.buffers.get")(function* (branchName: string) {
    return yield* Ref.get(ref).pipe(
      Effect.flatMap((map) => {
        return Option.match(HashMap.get(map, branchName), {
          onNone: () => Effect.fail(new Error(`Branch not found: ${branchName}`)),
          onSome: Effect.succeed,
        });
      }),
    );
  });

  const set = (branchName: string, buffered: EventLog.Buffered) => {
    return Ref.update(ref, HashMap.set(branchName, buffered));
  };

  const remove = (branchName: string) => {
    return Ref.update(ref, HashMap.remove(branchName));
  };

  return { get, set, remove };
});

const generateBranchId = customAlphabet(
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
  21,
);

export * as BranchService from "./branch.service";
