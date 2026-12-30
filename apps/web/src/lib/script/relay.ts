import { ClientRecordRepo } from "@manotes/shared/client-record.repo";
import type { GraphSyncMessages } from "@manotes/shared/graph-sync/contract/messages";
import { GraphSyncRelay } from "@manotes/shared/graph-sync/relay";
import { McpEncryption } from "@manotes/api/mcp/encryption";
import { McpRelay } from "@manotes/api/mcp/relay";
import { Array, Effect, Layer, Option, pipe, Schema, Semaphore } from "effect";
import type { Aead, SecureRandom } from "effect/crypto";
import { ScriptRun } from "./run";

const decodeRequest = Schema.decodeEffect(McpRelay.RequestPayloadFromJson);

const encodeAnswer = Schema.encodeSync(McpRelay.AnswerPayloadFromJson);

const decodeEnvelope = Schema.decodeEffect(McpEncryption.EnvelopeFromJson);

const encodeEnvelope = Schema.encodeSync(McpEncryption.EnvelopeFromJson);

type ScriptRunServices = Effect.Services<ReturnType<typeof ScriptRun.run>>;

/** Decrypts incoming relay requests with active `_tag = "client"` keys, runs them serially, and encrypts replies. */
export const layer = Layer.effect(
  GraphSyncRelay.Handler,
  Effect.gen(function* () {
    const services = yield* Effect.context<
      ClientRecordRepo.Service | Aead.Aead | SecureRandom.SecureRandom | ScriptRunServices
    >();

    const clientRepo = yield* ClientRecordRepo.Service;
    const serial = yield* Semaphore.make(1);

    const handle = Effect.fn("ScriptRelay.handle")(function* (
      request: GraphSyncMessages.RelayRequest,
    ) {
      const envelope = yield* decodeEnvelope(request.envelope).pipe(Effect.option);

      if (Option.isNone(envelope)) {
        yield* Effect.logWarning("Dropped relay request with malformed envelope");

        return Option.none();
      }

      const clients = yield* clientRepo.listActive().pipe(Effect.orElseSucceed(() => []));

      if (!Array.isReadonlyArrayNonEmpty(clients)) {
        yield* Effect.logWarning("Dropped relay request with no active client keys");

        return Option.none();
      }

      const requestAad = McpRelay.requestAad(request.requestId);

      const matched = yield* pipe(
        Array.map(
          clients,
          Effect.fnUntraced(function* (client) {
            const plaintext = yield* McpEncryption.decrypt({
              key: client.key,
              envelope: envelope.value,
              aad: requestAad,
            });

            return { client, plaintext };
          }),
        ),
        Effect.firstSuccessOf,
        Effect.option,
      );

      if (Option.isNone(matched)) {
        yield* Effect.logWarning("Dropped relay request that did not match any active client key");

        return Option.none();
      }

      const payload = yield* decodeRequest(matched.value.plaintext).pipe(Effect.option);

      if (Option.isNone(payload)) {
        yield* Effect.logWarning("Dropped relay request with invalid payload");

        return Option.none();
      }

      // Queued scripts keep the access filter captured at authentication.
      const run = ScriptRun.run({
        clientId: matched.value.client.id,
        access: matched.value.client.access,
        target: payload.value.target,
        source: payload.value.source,
        uploads: payload.value.uploads,
        label: "agent",
      });

      const result = yield* serial.withPermit(run).pipe(
        Effect.catchCause((cause) => {
          const failed: McpRelay.AnswerPayload = {
            output: [],
            error: "Script execution failed on device.",
          };

          return Effect.logError("Relay script run failed", cause).pipe(Effect.as(failed));
        }),
      );

      const answerEnvelope = yield* McpEncryption.encrypt({
        key: matched.value.client.key,
        plaintext: encodeAnswer(result),
        aad: McpRelay.answerAad(request.requestId),
      }).pipe(Effect.option);

      return Option.map(answerEnvelope, encodeEnvelope);
    }, Effect.provideContext(services));

    return GraphSyncRelay.Handler.of({ handle });
  }),
);

export * as ScriptRelay from "./relay";
