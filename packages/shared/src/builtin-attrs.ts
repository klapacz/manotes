import { Array, Option } from "effect";
import { RecordSchema } from "./record.schema";
import { AttrsSchema } from "./attrs.schema";
import type { PropRecordRepo } from "./prop-record.repo";

export const archivedId = RecordSchema.Id.make("builtin:archived");

export const archived = {
  id: archivedId,
  title: "Archived",
  prop_type: "bool",
  prop_default: AttrsSchema.PropVal.cases.bool.make({ val: false }),
} satisfies PropRecordRepo.Def<"bool">;

export const dateId = RecordSchema.Id.make("builtin:date");

export const date = {
  id: dateId,
  title: "Date",
  prop_type: "date",
  prop_default: null,
} satisfies PropRecordRepo.Def<"date">;

export const defs: readonly PropRecordRepo.Def[] = [archived, date];

export function find(id: RecordSchema.Id) {
  return Array.findFirst(defs, (def) => def.id === id);
}

export function isBuiltin(id: RecordSchema.Id) {
  return Option.isSome(find(id));
}

export function isHiddenTopProp(id: RecordSchema.Id) {
  return id === dateId;
}

export * as BuiltinAttrs from "./builtin-attrs";
