import { Context, Effect, Layer } from "effect";
import { customAlphabet } from "nanoid";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";
import { SqliteWasmClient } from "@manotes/sql-sqlite-wasm/sqlite-client";
import { DB } from "@manotes/shared/db.service";
import { OplogDB } from "@manotes/shared/oplog-db.service";

export const MAIN_BRANCH = "main";

export const SqlLive = Layer.effectContext(
  Effect.gen(function* () {
    const config = yield* DB.Config;

    const client = yield* makeSqlClient({
      workerName: `wa-sqlite-worker-${config.localGraphId}`,
      dbName: config.databasePath,
    });

    return Context.make(SqliteWasmClient.SqliteClient, client).pipe(
      Context.add(SqlClient.SqlClient, client),
    );
  }),
);

export const OplogSqlLive = Layer.effect(
  OplogDB.SqlClient,
  Effect.gen(function* () {
    const config = yield* DB.Config;

    return yield* makeSqlClient({
      workerName: `wa-sqlite-oplog-worker-${config.localGraphId}`,
      dbName: config.oplogDatabasePath,
    });
  }),
);

const generateBranchId = customAlphabet(
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz",
  21,
);

export const forkMain = Effect.fn("SqlLive.forkMain")(function* (
  sqlite: SqliteWasmClient.SqliteClient,
) {
  const name = `b_${generateBranchId()}`;
  yield* sqlite.branch.fork(MAIN_BRANCH, name);

  return name;
});

export function branchSqlLayer(branchName: string) {
  return Layer.effect(
    SqlClient.SqlClient,
    Effect.gen(function* () {
      const config = yield* DB.Config;

      return yield* makeSqlClient({
        workerName: `wa-sqlite-worker-${config.localGraphId}-${branchName}`,
        dbName: config.databasePath,
        branch: branchName,
      });
    }),
  );
}

const makeSqlClient = Effect.fn("SqlLive.makeSqlClient")(function* (opts: {
  readonly workerName: string;
  readonly dbName: string;
  readonly branch?: string;
}) {
  return yield* SqliteWasmClient.make({
    worker: Effect.acquireRelease(
      Effect.sync(() => {
        return new Worker(new URL("./worker.ts", import.meta.url), {
          type: "module",
          name: opts.workerName,
        });
      }),
      (worker) => Effect.sync(() => worker.terminate()),
    ),
    initMessage: { dbName: opts.dbName, branch: opts.branch ?? MAIN_BRANCH },
    installReactivityHooks: true,
  }).pipe(Effect.provide(Reactivity.layer));
});
