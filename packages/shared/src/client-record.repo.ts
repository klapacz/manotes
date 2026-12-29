import * as Model from "@manotes/model";
import { Array, Context, Effect, Layer, Option, Predicate } from "effect";
import { Query } from "effect-qb";
import * as Y from "yjs";
import { DB } from "./db.service";
import { Tables } from "./db.tables";
import { RecordDoc } from "./record/doc";
import { RecordFilter } from "./record/filter";
import { Filters } from "./record/filters";
import { YSchema } from "./y-schema";

const clientRowsPlan = Query.select({
  id: Tables.records.id,
  materializedYUpdate: Tables.records.materializedYUpdate,
}).pipe(
  Query.from(Tables.records),
  Query.where(
    RecordFilter.filterPredicate([
      Model.makeTargetFilterExpr.cmp({ val: ["_tag", "=", "client"] }),
      Filters.aliases.unarchived.make(),
    ]),
  ),
  Query.where(Query.eq(Tables.records.attrs_valid, 1)),
);

export class Service extends Context.Service<Service>()("ClientRecordRepo.Service", {
  make: Effect.gen(function* () {
    const db = yield* DB.Service;

    const listActive = Effect.fn("ClientRecordRepo.listActive")(function* () {
      const rows = yield* db.query(clientRowsPlan);

      const clients = yield* Effect.forEach(
        rows,
        Effect.fnUntraced(function* (row) {
          if (row.materializedYUpdate === null) return Option.none();

          return yield* readClient(row.id, row.materializedYUpdate).pipe(Effect.option);
        }),
      );

      return Array.getSomes(clients);
    });

    return { listActive };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(DB.Service.layer));
}

const readClient = Effect.fn("ClientRecordRepo.readClient")(function* (
  id: Model.RecordId,
  update: Uint8Array<ArrayBufferLike>,
) {
  const { doc, attrs } = yield* Effect.acquireRelease(
    Effect.sync(() => RecordDoc.make()),
    ({ doc }) => Effect.sync(() => doc.destroy()),
  );

  yield* Effect.sync(() => Y.applyUpdate(doc, update));
  const parsed = yield* YSchema.exportStrict(attrs);

  if (!Predicate.isTagged(parsed, "client")) return yield* Effect.fail("not-client");

  return { id, key: parsed.client_key, access: parsed.client_access ?? [] };
}, Effect.scoped);

export * as ClientRecordRepo from "./client-record.repo";
