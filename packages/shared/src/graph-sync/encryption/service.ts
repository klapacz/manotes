import type { OplogTables } from "../../oplog.tables";
import { Data, Effect, Layer, Context } from "effect";
import { Aead, Mac, SecureRandom } from "effect/crypto";
import { GraphSyncContext } from "../context";
import { GraphSyncEncryptionSchema } from "./schema";

export class StreamRefDerivationError extends Data.TaggedError(
  "GraphSyncEncryption.StreamRefDerivationError",
)<{ cause: unknown }> {}

export class EventEncryptionError extends Data.TaggedError(
  "GraphSyncEncryption.EventEncryptionError",
)<{ cause: unknown }> {}

export class InvalidEncryptedEventError extends Data.TaggedError(
  "GraphSyncEncryption.InvalidEncryptedEventError",
)<{ cause: unknown }> {}

export class Service extends Context.Service<Service>()("GraphSyncEncryption.Service", {
  make: Effect.gen(function* () {
    const context = yield* GraphSyncContext.Context;
    const aead = yield* Aead.Aead;
    const mac = yield* Mac.Mac;
    const random = yield* SecureRandom.SecureRandom;

    const streamRefKey = yield* Mac.key(Mac.hmacSha256, context.graphKey).pipe(
      Effect.mapError((cause) => new StreamRefDerivationError({ cause })),
    );

    const eventEncryptionKey = yield* Aead.key(Aead.aes256Gcm, context.graphKey).pipe(
      Effect.mapError((cause) => new EventEncryptionError({ cause })),
    );

    const deriveBranchStreamRef = Effect.fn("GraphSyncEncryptionService.deriveBranchStreamRef")(
      function* (branchId: OplogTables.BranchId) {
        return yield* mac
          .sign(streamRefKey, textEncoder.encode(`${STREAM_REF_CONTEXT}:${branchId}`))
          .pipe(Effect.mapError((cause) => new StreamRefDerivationError({ cause })));
      },
    );

    const encryptEventBody = Effect.fn("GraphSyncEncryptionService.encryptEventBody")(function* ({
      id,
      streamRef,
      createdAt,
      body,
    }: {
      id: string;
      streamRef: Uint8Array<ArrayBufferLike>;
      createdAt: GraphSyncEncryptionSchema.CreatedAt;
      body: GraphSyncEncryptionSchema.Body;
    }) {
      const version = GraphSyncEncryptionSchema.currentVersion;

      const authenticatedMetadata = yield* remapError(
        GraphSyncEncryptionSchema.encodeAuthenticatedMetadata({
          version,
          id,
          streamRef,
          createdAt,
        }),
        (cause) => new EventEncryptionError({ cause }),
      );

      const plaintext = yield* remapError(
        GraphSyncEncryptionSchema.encodeBody(body),
        (cause) => new EventEncryptionError({ cause }),
      );

      const iv = yield* random.randomBytes(EVENT_IV_LENGTH);

      const ciphertext = yield* aead
        .encrypt(eventEncryptionKey, plaintext, {
          nonce: iv,
          aad: authenticatedMetadata,
        })
        .pipe(Effect.mapError((cause) => new EventEncryptionError({ cause })));

      return {
        version,
        iv,
        ciphertext,
      } satisfies GraphSyncEncryptionSchema.Envelope;
    });

    const decryptEventBody = Effect.fn("GraphSyncEncryptionService.decryptEventBody")(function* ({
      id,
      streamRef,
      createdAt,
      envelope,
    }: {
      id: string;
      streamRef: Uint8Array<ArrayBufferLike>;
      createdAt: GraphSyncEncryptionSchema.CreatedAt;
      envelope: GraphSyncEncryptionSchema.Envelope;
    }) {
      const authenticatedMetadata = yield* remapError(
        GraphSyncEncryptionSchema.encodeAuthenticatedMetadata({
          version: envelope.version,
          id,
          streamRef,
          createdAt,
        }),
        (cause) => new InvalidEncryptedEventError({ cause }),
      );

      const decrypted = yield* aead
        .decrypt(eventEncryptionKey, envelope.ciphertext, {
          nonce: envelope.iv,
          aad: authenticatedMetadata,
        })
        .pipe(Effect.mapError((cause) => new InvalidEncryptedEventError({ cause })));

      return yield* remapError(
        GraphSyncEncryptionSchema.decodeBody(decrypted),
        (cause) => new InvalidEncryptedEventError({ cause }),
      );
    });

    return {
      deriveBranchStreamRef,
      encryptEventBody,
      decryptEventBody,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

// AES-GCM requires a unique IV for each encryption operation under the same
// key. Event payload encryption reuses one graph key for the whole sync session,
// so every encrypted event gets its own fresh IV.
const EVENT_IV_LENGTH = 12;

const STREAM_REF_CONTEXT = "manotes/graph-sync/stream-ref/v1:branch";

const textEncoder = new TextEncoder();

function remapError<A, E, E2>(
  effect: Effect.Effect<A, E>,
  mapError: (cause: E) => E2,
): Effect.Effect<A, E2> {
  return effect.pipe(Effect.mapError(mapError));
}

export * as GraphSyncEncryption from "./service";
