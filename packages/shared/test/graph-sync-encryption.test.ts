import * as Model from "@manotes/model";
import { Aead, Mac, SecureRandom } from "effect/crypto";
import { Buffer } from "node:buffer";
import { createDecipheriv, createHmac } from "node:crypto";
import { DateTime, Effect, Layer } from "effect";
import { decode, encode } from "msgpackr";
import { expect, it } from "vite-plus/test";
import { OplogTables } from "../src/oplog.tables";
import { GraphSyncContext } from "../src/graph-sync/context";
import { GraphSyncEncryptionSchema } from "../src/graph-sync/encryption/schema";
import { GraphSyncEncryption } from "../src/graph-sync/encryption/service";

const graphKey = new Uint8Array(32).fill(42);

const createdAt = DateTime.makeUnsafe("2026-11-26T12:00:00Z");

const recordId = Model.RecordId.make("record-1");

const payload = new Uint8Array([1, 2, 3]);

const layer = GraphSyncEncryption.Service.layer.pipe(
  Layer.provide(
    Layer.mergeAll(Aead.layerWebCrypto, Mac.layerWebCrypto).pipe(
      Layer.provideMerge(SecureRandom.layerWebCrypto),
    ),
  ),
  Layer.provide(
    Layer.succeed(GraphSyncContext.Context, {
      graphId: "graph-1",
      graphKey,
      publishFile: () => Effect.die("Unexpected file upload"),
    }),
  ),
);

it("rejects unsupported envelope versions before decryption", async () => {
  const bytes = encode({ version: 3, iv: "", ciphertext: "" });

  const result = await Effect.runPromise(
    GraphSyncEncryptionSchema.decodeEnvelope(bytes).pipe(Effect.result),
  );

  expect(result._tag).toBe("Failure");
});

it("encrypts branch and parent IDs and authenticates version 2 metadata", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const encryption = yield* GraphSyncEncryption.Service;
      const branchId = OplogTables.BranchId.make("draft");
      const streamRef = yield* encryption.deriveBranchStreamRef(branchId);

      const expectedRef = createHmac("sha256", graphKey)
        .update(`manotes/graph-sync/stream-ref/v1:branch:${branchId}`)
        .digest();

      expect(streamRef).toEqual(new Uint8Array(expectedRef));

      const metadata = { id: "op-2", streamRef, createdAt };

      const body = GraphSyncEncryptionSchema.BodySchema.cases.edit.make({
        branchId,
        parentIds: [OplogTables.OpId.make("op-1")],
        recordId,
        payload,
      });

      const envelope = yield* encryption.encryptOpBody({ ...metadata, body });
      expect(envelope.version).toBe(2);

      const aad = yield* GraphSyncEncryptionSchema.encodeAuthenticatedMetadata({
        ...metadata,
        version: 2,
      });

      const { iv, ciphertext } = envelope;
      const decipher = createDecipheriv("aes-256-gcm", graphKey, iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(ciphertext.subarray(-16));

      const opened = Buffer.concat([
        decipher.update(ciphertext.subarray(0, -16)),
        decipher.final(),
      ]);

      expect(decode(new Uint8Array(opened))).toEqual(body);
      expect(yield* encryption.decryptOpBody({ ...metadata, envelope })).toEqual(body);
      expect((yield* encryption.encryptOpBody({ ...metadata, body })).iv).not.toEqual(iv);

      for (const input of [
        { ...metadata, envelope, id: "other-op" },
        { ...metadata, envelope, streamRef: new Uint8Array(32) },
        { ...metadata, envelope, createdAt: DateTime.makeUnsafe("2026-11-27T12:00:00Z") },
        { ...metadata, envelope: { ...envelope, iv: new Uint8Array(12) } },
        { ...metadata, envelope: { ...envelope, ciphertext: new Uint8Array(ciphertext.length) } },
      ]) {
        const error = yield* encryption.decryptOpBody(input).pipe(Effect.flip);
        expect(error).toBeInstanceOf(GraphSyncEncryption.InvalidEncryptedOpError);
      }
    }).pipe(Effect.provide(layer)),
  );
});
