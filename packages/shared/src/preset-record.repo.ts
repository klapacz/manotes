import * as Model from "@manotes/model";
import { Query } from "effect-qb";
import { Array, Context, Effect, Layer, Option, Order, Schema, Struct, pipe } from "effect";
import type { RecordSchema } from "./record.schema";
import { EffectDB } from "./effect-db";
import { DB } from "./db.service";
import { Tables } from "./db.tables";
import { RecordFilter } from "./record/filter";
import { Filters } from "./record/filters";

export const ValidDef = Schema.Struct({
  id: Model.RecordId,
  title: Schema.NullOr(Schema.String),
  preset_filter: Schema.NullOr(Model.Filter).pipe(Schema.decodeTo(Model.Filter)),
  preset_default: Schema.Boolean,
  preset_view: Schema.optional(Schema.String),
});

export type Def = typeof ValidDef.Type;

export function findDefault(defs: readonly Def[]): Option.Option<Def> {
  return pipe(
    defs,
    Array.filter((def) => def.preset_default),
    Array.sort(Order.mapInput(Order.String, (def: Def) => def.id)),
    Array.head,
  );
}

export function viewSource(content: typeof RecordSchema.Content.Type) {
  const block = content.content?.find(
    (node) => node.type === "codeBlock" && node.attrs?.language === "view",
  );

  return (
    block?.content
      ?.map((node) => node.text)
      .join("")
      .trim() || undefined
  );
}

const decodeDefs = Schema.decodeEffect(Schema.Array(ValidDef));

export class Service extends Context.Service<Service>()("PresetRecordRepo.Service", {
  make: Effect.gen(function* () {
    const db = yield* DB.Service;

    const defPlan = defSelect.pipe(
      Query.from(Tables.records),
      Query.where(
        RecordFilter.filterPredicate([
          Model.makeTargetFilterExpr.cmp({ val: ["_tag", "=", "preset"] }),
          Filters.aliases.unarchived.make(),
        ]),
      ),
      Query.where(Query.eq(Tables.records.attrs_valid, 1)),
      Query.orderBy(Tables.records.title, "asc"),
      Query.orderBy(Tables.records.id, "asc"),
    );

    const listDefs = db.read("PresetRecordRepo.listDefs")(() => {
      return defPlan.pipe(
        EffectDB.query,
        EffectDB.map((rows) => {
          return rows.map(({ content, ...def }) => ({ ...def, preset_view: viewSource(content) }));
        }),
        EffectDB.flatMap(decodeDefs),
      );
    });

    return { listDefs };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(DB.Service.layer));
}

const defFields = ["id", "title", "preset_filter", "preset_default", "content"] as const;

// Preserve named JSON column types in emitted declarations.
const defColumns: Pick<typeof Tables.records, (typeof defFields)[number]> = Struct.pick(
  Tables.records,
  defFields,
);

const defSelect: ReturnType<typeof Query.select<typeof defColumns>> = Query.select(defColumns);

export type Row = Query.ResultRow<typeof defSelect>;

export * as PresetRecordRepo from "./preset-record.repo";
