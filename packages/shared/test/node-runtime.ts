import { fileURLToPath } from "node:url";
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { EffectDbSqliteFiles } from "@manotes/effect-db-sqlite/files";
import { Attrs } from "@manotes/shared/attrs.service";
import { DB } from "@manotes/shared/db.service";
import { OpRepo } from "@manotes/shared/oplog/op.repo";
import { OpLogWriter } from "@manotes/shared/op-log-writer.service";
import { OpLog } from "@manotes/shared/op-log.service";
import { ExecuteScript } from "@manotes/shared/execute-script";
import { Materializer } from "@manotes/shared/materializer.service";
import { Migrator } from "@manotes/shared/migrator";
import { OplogDB } from "@manotes/shared/oplog-db.service";
import { PropDef } from "@manotes/shared/prop-def.service";
import { RecordRepo } from "@manotes/shared/record.repo";
import { RuleRecord } from "@manotes/shared/rule-record.service";
import { Context, Effect, Layer } from "effect";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";

export const unexpectedFile = () => Effect.die("Unexpected file in a file-free fixture");

export const unexpectedDownload = () => Promise.reject(new Error("Unexpected download"));

export const nodeSandbox = ExecuteScript.Sandbox.of({
  make: (options) => new CodemodeSandbox(options),
});

export const oplogMigrations = EffectDbSqliteFiles.readMigrations(
  fileURLToPath(new URL("../../../apps/web/migrations-oplog", import.meta.url)),
);

export const dbLayer = Layer.effectContext(
  Effect.gen(function* () {
    const config = yield* DB.Config;

    const projectionSqlLayer = Layer.effect(
      SqlClient.SqlClient,
      SqliteClient.make({ filename: config.databasePath }),
    );

    const projectionLayer = Layer.provideMerge(DB.Service.layer, projectionSqlLayer);

    const oplogSqlLayer = Layer.effect(
      OplogDB.SqlClient,
      SqliteClient.make({ filename: config.oplogDatabasePath }),
    );

    const oplogLayer = Layer.provideMerge(OplogDB.Service.layer, oplogSqlLayer);

    const [projectionContext, oplogContext] = yield* Effect.zip(
      Effect.gen(function* () {
        const context = yield* Layer.build(projectionLayer);

        const migrations = yield* EffectDbSqliteFiles.readMigrations(
          fileURLToPath(new URL("../../../apps/web/migrations", import.meta.url)),
        );

        yield* Migrator.migrate(migrations).pipe(Effect.provide(context));
        yield* installReactivityHooks([
          "records",
          "props",
          "rule_expects",
          "materialization_checkpoint",
          "file_sync_checkpoint",
          "backlinks",
        ]).pipe(
          Effect.provide(context),
          Effect.catchCause((cause) => Effect.logError("Projection reactivity failed", cause)),
          Effect.forkScoped,
        );

        return context;
      }),
      Effect.gen(function* () {
        const context = yield* Layer.build(oplogLayer);
        const oplogSql = Context.get(context, OplogDB.SqlClient);

        const migrations = yield* oplogMigrations;

        yield* Migrator.migrate(migrations).pipe(
          Effect.provideService(SqlClient.SqlClient, oplogSql),
        );
        yield* installReactivityHooks(["op", "op_parent", "recordings"]).pipe(
          Effect.provideService(SqlClient.SqlClient, oplogSql),
          Effect.catchCause((cause) => Effect.logError("Oplog reactivity failed", cause)),
          Effect.forkScoped,
        );

        return context;
      }),
      { concurrent: true },
    );

    return Context.merge(projectionContext, oplogContext);
  }),
);

export const runtimeLayer = Layer.mergeAll(
  OpRepo.Service.layer,
  RecordRepo.Service.layer,
  Materializer.Service.layer,
  PropDef.Service.layer,
  RuleRecord.Service.layer,
  Attrs.Service.layer,
).pipe(Layer.provideMerge([OpLog.main, OpLogWriter.main]), Layer.provideMerge(dbLayer));

const installReactivityHooks = Effect.fn("SharedTestNodeRuntime.installReactivityHooks")(function* (
  tables: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const reactivity = yield* Reactivity.Reactivity;

  yield* sql.unsafe(
    `CREATE TEMP TABLE IF NOT EXISTS _manotes_reactivity_invalidations (
      table_name TEXT NOT NULL
    );`,
  );

  for (const table of tables) {
    const triggerPrefix = `_manotes_reactivity_${table}`;
    const tableName = sql.literal(`'${table}'`);

    yield* sql`CREATE TEMP TRIGGER IF NOT EXISTS ${sql(`${triggerPrefix}_insert`)}
      AFTER INSERT ON ${sql(table)}
      BEGIN
        INSERT INTO _manotes_reactivity_invalidations (table_name) VALUES (${tableName});
      END`;
    yield* sql`CREATE TEMP TRIGGER IF NOT EXISTS ${sql(`${triggerPrefix}_update`)}
      AFTER UPDATE ON ${sql(table)}
      BEGIN
        INSERT INTO _manotes_reactivity_invalidations (table_name) VALUES (${tableName});
      END`;
    yield* sql`CREATE TEMP TRIGGER IF NOT EXISTS ${sql(`${triggerPrefix}_delete`)}
      AFTER DELETE ON ${sql(table)}
      BEGIN
        INSERT INTO _manotes_reactivity_invalidations (table_name) VALUES (${tableName});
      END`;
  }

  while (true) {
    const invalidations = yield* sql.unsafe<{ table_name: string }>(
      `SELECT DISTINCT table_name FROM _manotes_reactivity_invalidations;`,
    );

    if (invalidations.length > 0) {
      yield* sql.unsafe(`DELETE FROM _manotes_reactivity_invalidations;`);
      yield* reactivity.invalidate(invalidations.map((row) => row.table_name));
    }

    yield* Effect.sleep("100 millis");
  }
});

export * as NodeTestRuntime from "./node-runtime";
