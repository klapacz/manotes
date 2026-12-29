import type * as Model from "@manotes/model";
import type { GraphSyncConfiguration } from "@manotes/shared/graph-sync/config";
import { BrowserCrypto } from "@effect/platform-browser";
import { Bytes, Data, Effect, Layer } from "effect";
import { Aead, Mac, SecureRandom } from "effect/crypto";
import { Hex } from "effect/encoding";
import { FetchHttpClient, HttpBody, HttpClient } from "effect/http";

export type Cloud = Extract<GraphSyncConfiguration.GraphSyncConfig, { mode: "cloud" }>;

export type RemoteFile = {
  readonly config: Cloud;
  readonly recordId: Model.RecordId;
};

export class UploadFailed extends Data.TaggedError("FileTransfer.UploadFailed")<{
  readonly status: number;
}> {
  override get message() {
    return `File upload failed (HTTP ${this.status}).`;
  }
}

export class DownloadFailed extends Data.TaggedError("FileTransfer.DownloadFailed")<{
  readonly status: number;
}> {
  override get message() {
    return `File download failed (HTTP ${this.status}).`;
  }
}

const ivLength = Aead.aes256Gcm.nonceLength;

const transferLayer = Layer.mergeAll(
  BrowserCrypto.layer,
  FetchHttpClient.layer,
  Layer.succeed(FetchHttpClient.RequestInit, { cache: "no-store", redirect: "error" }),
);

export const get = Effect.fn("FileTransfer.get")(
  function* (input: RemoteFile) {
    const transfer = yield* prepareTransfer(input);
    const response = yield* transfer.client.get(transfer.url);

    if (response.status !== 200) return yield* new DownloadFailed({ status: response.status });

    const body = new Uint8Array(yield* response.arrayBuffer);
    const iv = body.subarray(0, ivLength);
    const ciphertext = body.subarray(ivLength);

    return yield* transfer.aead.decrypt(transfer.key, ciphertext, {
      nonce: iv,
      aad: transfer.aad,
    });
  },
  Effect.scoped,
  Effect.provide(transferLayer),
);

export const put = Effect.fn("FileTransfer.put")(
  function* (input: RemoteFile & { readonly bytes: Uint8Array }) {
    const transfer = yield* prepareTransfer(input);
    const random = yield* SecureRandom.SecureRandom;
    const iv = yield* random.randomBytes(ivLength);

    const ciphertext = yield* transfer.aead.encrypt(transfer.key, input.bytes, {
      nonce: iv,
      aad: transfer.aad,
    });

    const body = HttpBody.uint8Array(Bytes.concat([iv, ciphertext]));
    const response = yield* transfer.client.put(transfer.url, { body });

    // A previous PUT may have succeeded before we lost the connection.
    if (response.status !== 201 && response.status !== 412) {
      return yield* new UploadFailed({ status: response.status });
    }
  },
  Effect.scoped,
  Effect.provide(transferLayer),
);

const prepareTransfer = Effect.fn("FileTransfer.prepareTransfer")(function* (input: RemoteFile) {
  const client = HttpClient.withScope(yield* HttpClient.HttpClient);
  const mac = yield* Mac.Mac;
  const aead = yield* Aead.Aead;
  const config = input.config;
  const refKey = yield* Mac.key(Mac.hmacSha256, config.graphKey);
  const key = yield* Aead.key(Aead.aes256Gcm, config.graphKey);

  const aad = new TextEncoder().encode(
    JSON.stringify(["manotes/file/v1", config.graphId, input.recordId]),
  );

  const ref = yield* mac.sign(refKey, aad);
  const url = `/api/files/${encodeURIComponent(config.graphId)}/${Hex.encode(ref)}`;

  return { client, url, aead, key, aad };
});

export * as FileTransfer from "./file-transfer";
