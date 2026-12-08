import { Context, Effect, Layer } from "effect";
import type { SqlClient as Sql } from "effect/sql";
import { DB } from "./db.service";

export class SqlClient extends Context.Service<SqlClient, Sql.SqlClient>()("OplogDB.SqlClient") {}

export class Service extends Context.Service<Service, DB.Database>()("OplogDB") {
  static readonly layer = Layer.unwrap(
    Effect.gen(function* () {
      const sql = yield* SqlClient;

      return Layer.succeed(Service, DB.makeFromSql(sql));
    }),
  );
}

export * as OplogDB from "./oplog-db.service";
