import { NodeCrypto } from "@effect/platform-node";
import { Effect, Layer, Redacted, Result } from "effect";
import { HttpClient } from "effect/http";
import { describe, expect, it } from "vite-plus/test";
import { ClientConfig } from "./config";
import { ClientRelay } from "./relay";
import { TestRelay } from "./test-relay";

describe("ClientRelay.execute", () => {
  it("encrypts the script request, posts it to the relay URL, and decrypts the answer", async () => {
    const url = await Effect.runPromise(ClientConfig.decodeRelayUrl(TestRelay.rawUrl));
    const script = 'console.log("hi"); return { title: null };';
    const response = { output: ["hi"], error: null, value: { title: null } };

    const fakeHttp = TestRelay.make((received) => {
      expect(received).toBe(script);

      return Effect.succeed(response);
    });

    const answer = await Effect.runPromise(
      ClientRelay.execute({ url, key: Redacted.make(TestRelay.key) }, script).pipe(
        Effect.provide(Layer.succeed(HttpClient.HttpClient, fakeHttp)),
        Effect.provide(NodeCrypto.layer),
      ),
    );

    expect(answer).toEqual(response);
  });

  it("surfaces relay HTTP error messages as RelayError", async () => {
    const url = await Effect.runPromise(ClientConfig.decodeRelayUrl(TestRelay.rawUrl));

    const result = await Effect.runPromise(
      ClientRelay.execute({ url, key: Redacted.make(TestRelay.key) }, "1").pipe(
        Effect.provide(Layer.succeed(HttpClient.HttpClient, TestRelay.offline)),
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
