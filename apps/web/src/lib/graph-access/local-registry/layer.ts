import { Effect, Context, Layer as EffectLayer } from "effect";
import { SqlClient } from "effect/sql";
import { SqliteWasmClient } from "@manotes/sql-sqlite-wasm/sqlite-client";
import { SqlLive } from "../../db/sql-live";
import { LocalRegistryRepo } from "./repo";

const REGISTRY_DATABASE_PATH = "local-registry.sqlite3";

const BaseLayer = SqliteWasmClient.layer({
  worker: Effect.gen(function* () {
    const worker = yield* Effect.acquireRelease(
      Effect.sync(() => {
        return new Worker(new URL("../../db/worker.ts", import.meta.url), {
          type: "module",
          name: "wa-sqlite-worker-local-registry",
        });
      }),
      (worker) => Effect.sync(() => worker.terminate()),
    );

    return worker;
  }),
  initMessage: { dbName: REGISTRY_DATABASE_PATH, branch: SqlLive.MAIN_BRANCH },
  installReactivityHooks: true,
});

export const Layer = EffectLayer.unwrap(
  Effect.gen(function* () {
    const context = yield* EffectLayer.build(BaseLayer);
    yield* LocalRegistryRepo.migrate.pipe(Effect.provide(context));

    return EffectLayer.succeedContext(
      context.pipe(Context.pick(SqliteWasmClient.SqliteClient, SqlClient.SqlClient)),
    );
  }),
);

export * as GraphAccessLocalRegistryLayer from "./layer";
