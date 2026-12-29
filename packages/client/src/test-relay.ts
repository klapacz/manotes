import { NodeCrypto } from "@effect/platform-node";
import { McpEncryption } from "@manotes/api/mcp/encryption";
import { McpRelay } from "@manotes/api/mcp/relay";
import { McpToken } from "@manotes/api/mcp/token";
import { Effect, Predicate, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { expect } from "vite-plus/test";

export const key = new Uint8Array(32).fill(7);

const token = McpToken.encodeSync({ version: 0, accountId: "acc-1", graphId: "graph-1" });

export const rawUrl = `https://manotes.example/relay/${token}`;

export const offline = HttpClient.make((request) => {
  return Effect.succeed(
    HttpClientResponse.fromWeb(
      request,
      new Response(JSON.stringify({ error: "No device is connected to this graph." }), {
        status: 503,
        headers: { "content-type": "application/json" },
      }),
    ),
  );
});

export function make(
  execute: (script: string, target: McpRelay.Target) => Effect.Effect<McpRelay.AnswerPayload>,
) {
  return HttpClient.make((request) => {
    return Effect.gen(function* () {
      expect(request.method).toBe("POST");
      expect(request.url).toBe(rawUrl);

      if (!Predicate.isTagged(request.body, "Uint8Array")) {
        throw new Error("Expected Uint8Array JSON body");
      }

      const rawBody = new TextDecoder().decode(request.body.body);
      const { requestId, envelope } = decodeRequest(JSON.parse(rawBody));

      const plaintext = yield* McpEncryption.decrypt({
        key,
        envelope: decodeEnvelope(envelope),
        aad: McpRelay.requestAad(requestId),
      }).pipe(Effect.orDie);

      const script = decodeScript(plaintext);
      const response = yield* execute(script.source, script.target);

      const answerEnvelope = yield* McpEncryption.encrypt({
        key,
        plaintext: encodeAnswer(response),
        aad: McpRelay.answerAad(requestId),
      }).pipe(Effect.map(encodeEnvelope), Effect.orDie);

      return HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify({ envelope: answerEnvelope }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    }).pipe(Effect.provide(NodeCrypto.layer));
  });
}

const decodeRequest = Schema.decodeUnknownSync(McpRelay.HttpRequest);

const decodeEnvelope = Schema.decodeSync(McpEncryption.EnvelopeFromJson);

const encodeEnvelope = Schema.encodeSync(McpEncryption.EnvelopeFromJson);

const decodeScript = Schema.decodeSync(McpRelay.RequestPayloadFromJson);

const encodeAnswer = Schema.encodeSync(McpRelay.AnswerPayloadFromJson);

export * as TestRelay from "./test-relay";
