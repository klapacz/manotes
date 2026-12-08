import { Context, Effect, Layer } from "effect";
import { DB } from "@manotes/shared/db.service";
import { OplogDB } from "@manotes/shared/oplog-db.service";
import { OplogSqlLive, SqlLive } from "../../db/sql-live";
import { Migrator } from "../../migrator";
import { GraphRuntimeDBResolution } from "./db-resolution";

// TODO: use the same log level for migration and for the app
export const layer = Effect.fnUntraced(function* (opts: { readonly localGraphId: string }) {
  const configLayer = Layer.succeed(
    DB.Config,
    DB.Config.of({
      localGraphId: opts.localGraphId,
      databasePath: GraphRuntimeDBResolution.getPath(opts.localGraphId),
      oplogDatabasePath: GraphRuntimeDBResolution.getOplogPath(opts.localGraphId),
    }),
  );

  const projectionLayer = DB.Service.layer.pipe(
    Layer.provideMerge(SqlLive),
    Layer.provideMerge(configLayer),
  );

  const oplogLayer = OplogDB.Service.layer.pipe(
    Layer.provideMerge(OplogSqlLive),
    Layer.provideMerge(configLayer),
  );

  const [projectionContext, oplogContext] = yield* Effect.zip(
    Layer.build(projectionLayer).pipe(
      Effect.tap((context) => Migrator.migrate.pipe(Effect.provide(context))),
    ),
    Layer.build(oplogLayer).pipe(
      Effect.tap((context) => Migrator.migrateOplog.pipe(Effect.provide(context))),
    ),
    { concurrent: true },
  );

  return Layer.succeedContext(Context.merge(projectionContext, oplogContext));
}, Layer.unwrap);

export * as GraphDatabase from "./database";
