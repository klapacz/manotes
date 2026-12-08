import { Data, Effect } from "effect";
import { SqlClient } from "effect/sql";
import { Migrator } from "@manotes/shared/migrator";
import { OplogDB } from "@manotes/shared/oplog-db.service";
import { Migrations } from "../../migrations/migrations";
import { OplogMigrations } from "../../migrations-oplog/migrations";

class Error extends Data.TaggedError("Migrator.Error")<{
  cause: Effect.Error<ReturnType<typeof Migrator.migrate>>;
}> {}

export const migrate = Migrator.migrate(Migrations.migrations).pipe(
  Effect.mapError((cause) => new Error({ cause })),
);

export const migrateOplog = Effect.gen(function* () {
  const oplogSql = yield* OplogDB.SqlClient;

  yield* Migrator.migrate(OplogMigrations.migrations).pipe(
    Effect.provideService(SqlClient.SqlClient, oplogSql),
    Effect.mapError((cause) => new Error({ cause })),
  );
});

export * as Migrator from "./migrator";
