import { EffectDbSqliteConfig } from "effect-db/sqlite";

export default EffectDbSqliteConfig.defineConfig({
  dialect: "sqlite",
  source: { include: ["./src/lib/oplog.tables.ts"] },
  migrations: { dir: "./migrations-oplog" },
});
