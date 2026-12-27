import * as ManotesApi from "@manotes/api";
import { Query } from "effect-qb";
import { Context, Effect, Layer, Schema, Struct } from "effect";
import { EffectDB } from "./effect-db";
import { DB } from "./db.service";
import { Tables } from "./db.tables";

export { PropDefs as Defs, PropDef as ValidDef, type PropDef as Def } from "@manotes/api";

const decodeDefs = Schema.decodeUnknownEffect(Schema.Array(ManotesApi.PropDef));

export class Service extends Context.Service<Service>()("PropRecordRepo.Service", {
  make: Effect.gen(function* () {
    const db = yield* DB.Service;

    const listDefs = db.read("PropRecordRepo.listDefs")(() => {
      return defSelect.pipe(
        Query.from(Tables.records),
        Query.where(
          Query.and(Query.eq(Tables.records._tag, "prop"), Query.eq(Tables.records.attrs_valid, 1)),
        ),
        Query.orderBy(Tables.records.title, "asc"),
        Query.orderBy(Tables.records.id, "asc"),
        EffectDB.query,
        EffectDB.flatMap(decodeDefs),
      );
    });

    return { listDefs };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(DB.Service.layer));
}

const defFields = ["id", "title", "prop_type", "prop_default", "prop_targets"] as const;

// Preserve named JSON column types in emitted declarations.
const defColumns: Pick<typeof Tables.records, (typeof defFields)[number]> = Struct.pick(
  Tables.records,
  defFields,
);

const defSelect: ReturnType<typeof Query.select<typeof defColumns>> = Query.select(defColumns);

export type Row = Query.ResultRow<typeof defSelect>;

export * as PropRecordRepo from "./prop-record.repo";
