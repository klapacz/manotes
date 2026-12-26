import { Effect, Layer, Context } from "effect";
import { nanoid } from "nanoid";
import { GraphEncryption } from "@manotes/shared/graph-encryption";
import { type Graph } from "@manotes/shared/graph-registry/contract";
import { KeyStore } from "../key-store/service";
import { LocalRegistry } from "../local-registry";
import { RemoteRegistryService } from "../remote-registry/service";
import { SessionService } from "../session/service";
import type { GraphBackupSchema } from "@manotes/shared/graph-backup/schema";
import { GraphAccessCommandsDelete } from "./delete";
import { GraphInitialize } from "../graph-runtime/initialize";

export type CreateLocalInput = {
  displayName: string;
  backup?: GraphBackupSchema.Bundle;
};

export type CreateSyncedInput = {
  displayName: string;
  password: string;
};

export type OpenCloudOnDeviceInput = {
  graph: Graph;
};

export class Service extends Context.Service<Service>()("GraphAccess.Commands.Provision.Service", {
  make: Effect.gen(function* () {
    const keyStore = yield* KeyStore.Service;

    const createLocal = Effect.fn("GraphAccessCommandsProvision.createLocal")(function* ({
      displayName,
      backup,
    }: CreateLocalInput) {
      const graphs = yield* GraphAccessCommandsDelete.Service;
      const graph = yield* LocalRegistry.Repo.insertGraph(makeLocalRecord({ displayName }));

      yield* GraphInitialize.initialize({ localGraphId: graph.localGraphId, backup }).pipe(
        Effect.onError(() => {
          return graphs.deleteLocal(graph.localGraphId).pipe(
            Effect.catchCause((cause) => {
              return Effect.logError("Failed to clean up the new graph", cause);
            }),
          );
        }),
      );

      return graph;
    });

    const createSynced = Effect.fn("GraphAccessCommandsProvision.createSynced")(function* ({
      displayName,
      password,
    }: CreateSyncedInput) {
      const wrapped = yield* GraphEncryption.createGraphKey(password);
      const session = yield* SessionService.Service.use((svc) => svc.get);
      const client = yield* RemoteRegistryService.Service;

      const graph = yield* client("createGraph", {
        displayName,
        graphKeyEnvelope: wrapped.envelope,
      });

      const localGraph = yield* createCloudGraph({
        graphId: graph.graphId,
        displayName: graph.displayName,
        graphKeyEnvelope: graph.graphKeyEnvelope,
        accountId: session.accountId,
      });

      yield* keyStore.set(wrapped.envelope, wrapped.graphKey);
      yield* GraphInitialize.initialize({
        localGraphId: localGraph.localGraphId,
      });

      return localGraph;
    });

    const openCloudOnDevice = Effect.fn("GraphAccessCommandsProvision.openCloudOnDevice")(
      function* ({ graph }: OpenCloudOnDeviceInput) {
        const session = yield* SessionService.Service.use((svc) => svc.get);

        return yield* createCloudGraph({
          graphId: graph.graphId,
          displayName: graph.displayName,
          graphKeyEnvelope: graph.graphKeyEnvelope,
          accountId: session.accountId,
        });
      },
    );

    return { createLocal, createSynced, openCloudOnDevice };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(KeyStore.Service.layer),
    Layer.provide(SessionService.Service.layer),
  );
}

const createCloudGraph = Effect.fn("GraphAccessCommandsProvision.createCloudGraph")(function* ({
  graphId,
  displayName,
  graphKeyEnvelope,
  accountId,
}: {
  graphId: string;
  displayName: string;
  graphKeyEnvelope: GraphEncryption.GraphKeyEnvelope;
  accountId: string;
}) {
  return yield* LocalRegistry.Repo.insertGraph({
    localGraphId: nanoid(LOCAL_GRAPH_ID_LENGTH),
    displayName,
    status: "active",
    mode: "cloud",
    graphId,
    accountId,
    graphKeyEnvelope,
  });
});

const makeLocalRecord = ({ displayName }: CreateLocalInput): LocalRegistry.Schema.LocalRecord => ({
  localGraphId: nanoid(LOCAL_GRAPH_ID_LENGTH),
  displayName,
  status: "active",
  mode: "local",
  graphId: null,
  accountId: null,
  graphKeyEnvelope: null,
});

const LOCAL_GRAPH_ID_LENGTH = 6;

export * as GraphAccessCommandsProvision from "./provision";
