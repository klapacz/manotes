import { Column, Table } from "effect-qb";

export {
  records,
  props,
  ruleExpects,
  backlinks,
  materializationCheckpoint,
  type Record,
  type Prop,
  type RuleExpect,
  type Backlink,
  type MaterializationCheckpoint,
} from "@manotes/shared/db.tables";

export const fileSyncCheckpoint = Table.make("file_sync_checkpoint", {
  id: Column.int().pipe(Column.primaryKey),
  lastDownloadedLocalSeq: Column.int(),
});

export type FileSyncCheckpoint = Table.SelectOf<typeof fileSyncCheckpoint>;

export * as Tables from "./db.tables";
