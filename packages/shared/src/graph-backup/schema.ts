import { Effect, Schema, SchemaGetter } from "effect";
import * as Y from "yjs";
import { OplogTables } from "../oplog.tables";
import { RecordSchema } from "../record.schema";

const metadata = {
  exportedAt: Schema.DateTimeUtcFromString,
  sourceGraphDisplayName: Schema.String,
};

export const Record = Schema.Struct({
  recordId: RecordSchema.CreateId,
  payload: Schema.Uint8ArrayFromBase64,
  createdAt: Schema.DateTimeUtcFromString,
  id: Schema.NonEmptyString,
});

export type Record = typeof Record.Type;

export const EventBundle = Schema.Struct({
  version: Schema.Literal(2),
  ...metadata,
  events: Schema.Array(Record),
});

export type EventBundle = typeof EventBundle.Type;

const common = {
  id: OplogTables.OpId,
  branchId: OplogTables.BranchId,
  parentIds: Schema.Array(OplogTables.OpId),
  createdAt: Schema.DateTimeUtcFromString,
};

const YjsUpdate = Schema.Uint8ArrayFromBase64.pipe(
  Schema.decode({
    decode: SchemaGetter.checkEffect((bytes) => {
      return Effect.try(() => Y.decodeUpdate(bytes)).pipe(
        Effect.match({
          onFailure: () => "Invalid Yjs update",
          onSuccess: () => true,
        }),
      );
    }),
    encode: SchemaGetter.passthrough(),
  }),
);

const recordOp = { ...common, recordId: RecordSchema.CreateId, payload: YjsUpdate };

export const Op = Schema.TaggedUnion({
  edit: recordOp,
  upload: recordOp,
  merge: { ...common, recordId: Schema.Null, payload: Schema.Null },
});

export type Op = typeof Op.Type;

// File order replaces localSeq. Requiring earlier parents also rules out cycles.
export const Operations = Schema.Array(Op).pipe(
  Schema.check(
    Schema.makeFilter((ops) => {
      const seen = new Set<OplogTables.OpId>();

      for (const op of ops) {
        if (seen.has(op.id)) return "Duplicate operation ID";

        if (op.parentIds.some((parent) => !seen.has(parent))) {
          return "Missing or out-of-order parent";
        }

        if (op.parentIds.length > 1 && new Set(op.parentIds).size !== op.parentIds.length) {
          return "Duplicate parent";
        }

        seen.add(op.id);
      }

      return true;
    }),
  ),
);

export const Bundle = Schema.Struct({
  version: Schema.Literal(3),
  ...metadata,
  ops: Operations,
  files: Schema.Array(
    Schema.Struct({
      recordId: RecordSchema.CreateId,
      bytes: Schema.Uint8ArrayFromBase64,
    }),
  ),
});

export type Bundle = typeof Bundle.Type;

export const File = Schema.fromJsonString(Bundle);

export type File = typeof File.Type;

export const encodeBundle = Schema.encodeEffect(Bundle);

export const decodeBundle = Schema.decodeUnknownEffect(Bundle);

export const encodeFile = Schema.encodeEffect(File);

export const decodeFile = Schema.decodeUnknownEffect(File);

export * as GraphBackupSchema from "./schema";
