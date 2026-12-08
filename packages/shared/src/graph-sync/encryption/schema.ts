import { RecordSchema } from "../../record.schema";
import { Msgpack } from "../../msgpack";
import { Schema } from "effect";

export const EnvelopeSchema = Schema.Struct({
  version: Schema.Literals([0]),
  iv: Schema.Uint8ArrayFromBase64,
  ciphertext: Schema.Uint8ArrayFromBase64,
});

export type Envelope = Schema.Schema.Type<typeof EnvelopeSchema>;

const EnvelopeMsgPack = Msgpack.schema(EnvelopeSchema);

export const decodeEnvelope = Schema.decodeEffect(EnvelopeMsgPack);

export const encodeEnvelope = Schema.encodeEffect(EnvelopeMsgPack);

export const BodySchema = Schema.TaggedUnion({
  event: {
    branchId: Schema.NonEmptyString,
    parents: Schema.Array(Schema.NonEmptyString),
    recordId: RecordSchema.Id,
    payload: Schema.Uint8Array,
  },
  merge: {
    branchId: Schema.NonEmptyString,
    parents: Schema.Array(Schema.NonEmptyString),
  },
  abandon: {
    branchId: Schema.NonEmptyString,
    parents: Schema.Array(Schema.NonEmptyString),
  },
});

export type Body = Schema.Schema.Type<typeof BodySchema>;

const BodyMsgPack = Msgpack.schema(BodySchema);

export const decodeBody = Schema.decodeEffect(BodyMsgPack);

export const encodeBody = Schema.encodeEffect(BodyMsgPack);

export type CreatedAt = Schema.Schema.Type<typeof Schema.DateTimeUtc>;

export const AuthenticatedMetadataSchema = Schema.Struct({
  version: Schema.Literals([0]),
  id: Schema.NonEmptyString,
  streamRef: Schema.Uint8Array,
  createdAt: Schema.DateTimeUtcFromString,
});

export type AuthenticatedMetadata = Schema.Schema.Type<typeof AuthenticatedMetadataSchema>;

const AuthenticatedMetadataMsgPack = Msgpack.schema(AuthenticatedMetadataSchema);

export const encodeAuthenticatedMetadata = Schema.encodeEffect(AuthenticatedMetadataMsgPack);

export * as GraphSyncEncryptionSchema from "./schema";
