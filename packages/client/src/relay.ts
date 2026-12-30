import { McpEncryption } from "@manotes/api/mcp/encryption";
import { McpRelay } from "@manotes/api/mcp/relay";
import { Data, Effect, FileSystem, Redacted, Schema } from "effect";
import { SecureRandom } from "effect/crypto";
import { HttpBody, HttpClient, HttpClientResponse } from "effect/http";
import { ClientConfig } from "./config";

const encodeRequest = Schema.encodeSync(McpRelay.RequestPayloadFromJson);

const decodeAnswer = Schema.decodeEffect(McpRelay.AnswerPayloadFromJson);

const encodeEnvelope = Schema.encodeSync(McpEncryption.EnvelopeFromJson);

const decodeEnvelope = Schema.decodeEffect(McpEncryption.EnvelopeFromJson);

const decodeHttpResponse = HttpClientResponse.schemaBodyJson(McpRelay.HttpResponse);

const decodeHttpError = HttpClientResponse.schemaBodyJson(McpRelay.HttpError);

export class RelayError extends Data.TaggedError("ClientRelay.RelayError")<{
  readonly reason: string;
}> {
  override get message() {
    return this.reason;
  }
}

export const targets = { client: McpRelay.client, main: McpRelay.main };

export const execute = Effect.fn("ClientRelay.execute")(function* (
  graph: ClientConfig.GraphEntry,
  source: string,
  target: McpRelay.Target = targets.client,
  uploads?: ReadonlyArray<McpRelay.Upload>,
) {
  const random = yield* SecureRandom.SecureRandom;
  const http = yield* HttpClient.HttpClient;
  const key = Redacted.value(graph.key);
  const requestId = yield* random.uuidV4();

  const envelope = yield* McpEncryption.encrypt({
    key,
    plaintext: encodeRequest({ target, source, uploads }),
    aad: McpRelay.requestAad(requestId),
  }).pipe(Effect.map(encodeEnvelope));

  const response = yield* http.post(ClientConfig.encodeRelayUrl(graph.url), {
    body: HttpBody.jsonUnsafe({ requestId, envelope } satisfies McpRelay.HttpRequest),
  });

  if (response.status < 200 || response.status >= 300) {
    const reason = yield* decodeHttpError(response).pipe(
      Effect.map(({ error }) => error),
      Effect.orElseSucceed(() => `Relay request failed with HTTP ${response.status}.`),
    );

    return yield* new RelayError({ reason });
  }

  const { envelope: rawEnvelope } = yield* decodeHttpResponse(response);
  const answerEnvelope = yield* decodeEnvelope(rawEnvelope);

  const plaintext = yield* McpEncryption.decrypt({
    key,
    envelope: answerEnvelope,
    aad: McpRelay.answerAad(requestId),
  });

  return yield* decodeAnswer(plaintext);
});

export const saveDownloads = Effect.fn("ClientRelay.saveDownloads")(function* (
  downloads: ReadonlyArray<McpRelay.Download> | undefined,
) {
  const fs = yield* FileSystem.FileSystem;

  for (const download of downloads ?? []) {
    yield* fs.writeFile(download.path, download.bytes);
  }
});

export * as ClientRelay from "./relay";
