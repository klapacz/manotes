import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Layer, Redacted, Result } from "effect";
import { HttpClient } from "effect/http";
import { describe, expect, it } from "vite-plus/test";
import { ClientConfig } from "./config";
import { ClientRelay } from "./relay";
import { TestRelay } from "./test-relay";

describe("ClientRelay.execute", () => {
  it("encrypts the script request, posts it to the relay URL, and decrypts the answer", async () => {
    const url = await Effect.runPromise(ClientConfig.decodeRelayUrl(TestRelay.rawUrl));
    const script = 'console.log("hi"); return { title: null };';
    const downloads = [{ path: "./take.wav", bytes: new Uint8Array([0, 255, 128]) }];
    const response = { output: ["hi"], error: null, value: { title: null }, downloads };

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

describe("ClientRelay.saveDownloads", () => {
  it("writes to the supplied path and replaces existing contents", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const path = `${dir}/take.wav`;
        const bytes = new Uint8Array([0, 255, 128]);
        yield* ClientRelay.saveDownloads([{ path, bytes }]);
        expect(new Uint8Array(yield* fs.readFile(path))).toEqual(bytes);

        yield* ClientRelay.saveDownloads([{ path, bytes: bytes.slice(1) }]);
        expect(new Uint8Array(yield* fs.readFile(path))).toEqual(bytes.slice(1));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });
});
