import { NodeCrypto } from "@effect/platform-node";
import { McpEncryption } from "@manotes/shared/mcp/encryption";
import { McpRelay } from "@manotes/shared/mcp/relay";
import { McpToken } from "@manotes/shared/mcp/token";
import { Effect, Layer, Predicate, Redacted, Result, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { describe, expect, it } from "vite-plus/test";
import { ClientConfig } from "./config";
import { ClientRelay } from "./relay";

describe("ClientRelay.execute", () => {
  it("encrypts the script request, posts it to the relay URL, and decrypts the answer", async () => {
    const key = new Uint8Array(32).fill(7);
    const token = McpToken.encodeSync({ version: 0, accountId: "acc-1", graphId: "graph-1" });
    const rawUrl = `https://manotes.example/relay/${token}`;
    const url = await Effect.runPromise(ClientConfig.decodeRelayUrl(rawUrl));
    const script = 'console.log("hi"); return { title: null };';
    const response = { output: ["hi"], error: null, value: { title: null } };

    const fakeHttp = HttpClient.make((request) => {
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

        expect(decodeScript(plaintext)).toEqual({ script });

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

    const answer = await Effect.runPromise(
      ClientRelay.execute({ url, key: Redacted.make(key) }, script).pipe(
        Effect.provide(Layer.succeed(HttpClient.HttpClient, fakeHttp)),
        Effect.provide(NodeCrypto.layer),
      ),
    );

    expect(answer).toEqual(response);
  });

  it("surfaces relay HTTP error messages as RelayError", async () => {
    const key = new Uint8Array(32).fill(7);
    const token = McpToken.encodeSync({ version: 0, accountId: "acc-1", graphId: "graph-1" });

    const url = await Effect.runPromise(
      ClientConfig.decodeRelayUrl(`https://manotes.example/relay/${token}`),
    );

    const fakeHttp = HttpClient.make((request) => {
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

    const result = await Effect.runPromise(
      ClientRelay.execute({ url, key: Redacted.make(key) }, "1").pipe(
        Effect.provide(Layer.succeed(HttpClient.HttpClient, fakeHttp)),
        Effect.provide(NodeCrypto.layer),
        Effect.result,
      ),
    );

    expect(Result.isFailure(result)).toBe(true);

    if (!Result.isFailure(result)) return;
    expect(result.failure).toBeInstanceOf(ClientRelay.RelayError);
    expect(result.failure.message).toBe("No device is connected to this graph.");
  });
});

const decodeRequest = Schema.decodeUnknownSync(McpRelay.HttpRequest);

const decodeEnvelope = Schema.decodeSync(McpEncryption.EnvelopeFromJson);

const encodeEnvelope = Schema.encodeSync(McpEncryption.EnvelopeFromJson);

const decodeScript = Schema.decodeSync(McpRelay.RequestPayloadFromJson);

const encodeAnswer = Schema.encodeSync(McpRelay.AnswerPayloadFromJson);
