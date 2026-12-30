import { RecordSchema } from "../../record.schema";
import { Msgpack } from "../../msgpack";
import { OplogTables } from "../../oplog.tables";
import { Schema, Struct } from "effect";

export const currentVersion = 2;

// Existing Dust graphs still replay v1 edits and merges.
const Version = Schema.Literals([1, currentVersion]);

export const EnvelopeSchema = Schema.Struct({
  version: Version,
  iv: Schema.Uint8ArrayFromBase64,
  ciphertext: Schema.Uint8ArrayFromBase64,
});

export type Envelope = Schema.Schema.Type<typeof EnvelopeSchema>;

const EnvelopeMsgPack = Msgpack.schema(EnvelopeSchema);

export const decodeEnvelope = Schema.decodeEffect(EnvelopeMsgPack);

export const encodeEnvelope = Schema.encodeEffect(EnvelopeMsgPack);

const ancestry = {
  branchId: OplogTables.BranchId,
  parentIds: Schema.Array(OplogTables.OpId),
};

const recordOp = { ...ancestry, recordId: RecordSchema.CreateId, payload: Schema.Uint8Array };

export const BodySchema = Schema.TaggedUnion({
  edit: recordOp,
  upload: recordOp,
  merge: { ...ancestry, recordId: Schema.Null, payload: Schema.Null },
});

export type Body = Schema.Schema.Type<typeof BodySchema>;

export function makeBody(input: {
  readonly op: OplogTables.Op;
  readonly parentIds: ReadonlyArray<OplogTables.OpId>;
}): Body {
  const common = { branchId: input.op.branchId, parentIds: input.parentIds };

  return OplogTables.Op.match(input.op, {
    edit: (op) => {
      return BodySchema.cases.edit.make({ ...common, ...Struct.pick(op, ["recordId", "payload"]) });
    },
    upload: (op) => {
      return BodySchema.cases.upload.make({
        ...common,
        ...Struct.pick(op, ["recordId", "payload"]),
      });
    },
    merge: () => BodySchema.cases.merge.make({ ...common, recordId: null, payload: null }),
  });
}

const BodyMsgPack = Msgpack.schema(BodySchema);

export const encodeBody = Schema.encodeEffect(BodyMsgPack);

export const decodeBody = Schema.decodeEffect(BodyMsgPack);

export type CreatedAt = Schema.Schema.Type<typeof Schema.DateTimeUtc>;

export const AuthenticatedMetadataSchema = Schema.Struct({
  version: Version,
  id: Schema.NonEmptyString,
  streamRef: Schema.Uint8Array,
  createdAt: Schema.DateTimeUtcFromString,
});

export type AuthenticatedMetadata = Schema.Schema.Type<typeof AuthenticatedMetadataSchema>;

const AuthenticatedMetadataMsgPack = Msgpack.schema(AuthenticatedMetadataSchema);

export const encodeAuthenticatedMetadata = Schema.encodeEffect(AuthenticatedMetadataMsgPack);

export * as GraphSyncEncryptionSchema from "./schema";
