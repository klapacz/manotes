import * as Model from "@manotes/model";
import { Array, Option } from "effect";

export const archivedId = Model.RecordId.make("builtin:archived");

export const archived = {
  id: archivedId,
  title: "Archived",
  prop_type: "bool",
  prop_default: Model.PropValue.cases.bool.make({ val: false }),
} satisfies Model.PropDef<"bool">;

export const dateId = Model.RecordId.make("builtin:date");

export const date = {
  id: dateId,
  title: "Date",
  prop_type: "date",
  prop_default: null,
} satisfies Model.PropDef<"date">;

export const extId = Model.RecordId.make("builtin:ext");

export const ext = {
  id: extId,
  title: "Extension",
  prop_type: "text",
  prop_default: null,
} satisfies Model.PropDef<"text">;

export const defs: readonly Model.PropDef[] = [archived, date, ext];

export function find(id: Model.RecordId) {
  return Array.findFirst(defs, (def) => def.id === id);
}

export function isBuiltin(id: Model.RecordId) {
  return Option.isSome(find(id));
}

export function isHiddenTopProp(id: Model.RecordId) {
  return id === dateId;
}

export * as BuiltinAttrs from "./builtin-attrs";
