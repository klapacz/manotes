import * as Model from "@manotes/model";
import { Schema } from "effect";

export const Record = Schema.Struct({
  date: Model.PlainDateString,
  backlink: Schema.NullOr(Model.RecordId),
});

export type Record = typeof Record.Type;

const Json = Schema.fromJsonString(Record);

export const encode = Schema.encodeEffect(Json);

export const decode = Schema.decodeEffect(Json);

export * as AudioMemoIntent from "./intent";
