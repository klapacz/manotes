import { RecordSchema } from "@manotes/shared/record.schema";
import { Column, Table, Type } from "effect-qb";
import { Schema } from "effect";

export {
  records,
  props,
  ruleExpects,
  events,
  backlinks,
  materializationCheckpoint,
  type Record,
  type Prop,
  type RuleExpect,
  type Event,
  type Backlink,
  type MaterializationCheckpoint,
} from "@manotes/shared/db.tables";

export const recordings = Table.make("recordings", {
  path: Column.text().pipe(Column.primaryKey),
  recordedAt: Column.text(),
  mimeType: Column.text(),
  durationMs: Column.int().pipe(Column.nullable),
  state: Column.custom(Schema.Literals(["pending", "completed", "error"]), Type.text()),
  recordId: Column.text().pipe(Column.schema(RecordSchema.Id)),
  intent: Column.text(),
});

export type Recording = Table.SelectOf<typeof recordings>;

export const branches = Table.make("branches", {
  name: Column.text().pipe(Column.primaryKey),
  parent: Column.text(),
  baseLocalSeq: Column.int(),
});

export type Branch = Table.SelectOf<typeof branches>;

export * as Tables from "./db.tables";
