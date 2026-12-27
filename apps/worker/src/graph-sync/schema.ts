import { Schema, SchemaGetter, Struct } from "effect";
import { GraphSyncMessages } from "@manotes/shared/graph-sync/contract/messages";

export const Record = Schema.Struct({
  commitSeq: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
  id: Schema.NonEmptyString,
  streamRef: Schema.Uint8Array,
  // Opaque encrypted operation envelope bytes. The server never decrypts them.
  payload: Schema.instanceOf(Uint8Array<ArrayBufferLike>),
  createdAt: Schema.DateTimeUtcFromString,
});

export const CommittedOpFromRecord = Record.pipe(
  Schema.decodeTo(Schema.toType(GraphSyncMessages.CommittedOp), {
    decode: SchemaGetter.transform((record) => new GraphSyncMessages.CommittedOp(record)),
    encode: SchemaGetter.passthrough({ strict: false }),
  }),
);

export const CreateRecord = Record.mapFields(Struct.omit(["commitSeq"]));

export type RawRecord = typeof Record.Encoded;

export type RawCreateRecord = typeof CreateRecord.Encoded;

export const decodeNonEmptyArray = Schema.decodeEffect(Schema.NonEmptyArray(CommittedOpFromRecord));

export const decodeArray = Schema.decodeEffect(Schema.Array(CommittedOpFromRecord));

export const encodeCreateRecords = Schema.encodeEffect(Schema.NonEmptyArray(CreateRecord));

export * as GraphSyncOpSchema from "./schema.ts";
