import { Effect, HashMap, Layer, Schema, Context, SubscriptionRef, Option } from "effect";
import { GraphEncryption } from "@manotes/shared/graph-encryption";
import { SqlClient } from "effect/sql";
import { LocalRegistry } from "../local-registry";
import { GraphAccessLocalRegistryLayer } from "../local-registry/layer";

type GraphKeyId = string;

type UnwrappedGraphKey = Uint8Array;

export type Memory = HashMap.HashMap<GraphKeyId, UnwrappedGraphKey>;

const encodeWrappedGraphKey = Schema.encodeEffect(Schema.Uint8ArrayFromBase64);

const toGraphKeyId = (envelope: GraphEncryption.GraphKeyEnvelope) => {
  return encodeWrappedGraphKey(envelope.wrappedGraphKey);
};

export class Service extends Context.Service<Service>()("GraphAccess.KeyStore.Service", {
  make: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const ref = yield* SubscriptionRef.make<Memory>(HashMap.empty());

    const set = Effect.fn("GraphAccessKeyStore.set")(function* (
      envelope: GraphEncryption.GraphKeyEnvelope,
      graphKey: UnwrappedGraphKey,
    ) {
      const key = yield* toGraphKeyId(envelope);
      yield* SubscriptionRef.update(ref, HashMap.set(key, graphKey));
    });

    const get = Effect.fn("GraphAccessKeyStore.get")(function* (
      envelope: GraphEncryption.GraphKeyEnvelope,
      memory?: Memory,
    ) {
      const key = yield* toGraphKeyId(envelope);
      const keys = memory ?? (yield* SubscriptionRef.get(ref));
      const memoryKey = HashMap.get(keys, key);

      if (Option.isSome(memoryKey)) return memoryKey;

      return yield* LocalRegistry.Repo.findRememberedKey({ envelope }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.map(Option.map(({ rememberedGraphKey }) => rememberedGraphKey)),
      );
    });

    const remember = Effect.fn("GraphAccessKeyStore.remember")(function* (
      envelope: GraphEncryption.GraphKeyEnvelope,
      graphKey: UnwrappedGraphKey,
    ) {
      yield* LocalRegistry.Repo.saveRememberedKey({ envelope, graphKey }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
    });

    const remove = Effect.fn("GraphAccessKeyStore.remove")(function* (
      envelope: GraphEncryption.GraphKeyEnvelope,
    ) {
      const key = yield* toGraphKeyId(envelope);
      yield* LocalRegistry.Repo.forgetRememberedKey({ envelope }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      yield* SubscriptionRef.update(ref, HashMap.remove(key));
    });

    return {
      set,
      get,
      remove,
      remember,
      memory: SubscriptionRef.changes(ref),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(GraphAccessLocalRegistryLayer.Layer),
  );
}

export * as KeyStore from "./service";
