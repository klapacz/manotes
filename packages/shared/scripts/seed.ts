import { NodeCrypto, NodeRuntime, NodeServices } from "@effect/platform-node";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { DB } from "@manotes/shared/db.service";
import { DevEnv } from "@manotes/shared/dev-env";
import { GraphBackup } from "@manotes/shared/graph-backup/service";
import { GraphEncryption } from "@manotes/shared/graph-encryption";
import { GraphRegistryRpc } from "@manotes/shared/graph-registry/contract";
import { GraphSyncContext } from "@manotes/shared/graph-sync/context";
import { GraphSyncEncryption } from "@manotes/shared/graph-sync/encryption/service";
import { GraphSyncMachineErrors } from "@manotes/shared/graph-sync/machine/errors";
import { GraphSyncOpLog } from "@manotes/shared/graph-sync/op-log.service";
import { GraphSync } from "@manotes/shared/graph-sync/service";
import { GraphSyncStatus } from "@manotes/shared/graph-sync/status";
import { SyncStatusCloud } from "@manotes/shared/graph-sync/status.schema";
import {
  Config,
  Console,
  Effect,
  Layer,
  Option,
  Predicate,
  Redacted,
  Schedule,
  Schema,
  Stream,
  SubscriptionRef,
} from "effect";
import { SecureRandom } from "effect/crypto";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { Reactivity } from "effect/reactivity";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { DevEntry } from "../../../scripts/dev-entry.ts";
import { NodeTestRuntime } from "../test/node-runtime";
import { bundle } from "./generate-demo-graph";

const seed = Effect.gen(function* () {
  const id = yield* Config.schema(DevEntry.Id, DevEnv.names.seedId);
  const previous = yield* DevEntry.read(id).pipe(Effect.option);

  // Alchemy can reconcile again during the same dev invocation. Keep manual edits.
  if (Option.isSome(previous)) return id;

  const origin = yield* Config.NonEmptyString(DevEnv.names.seedApiUrl);
  const secret = yield* Config.Redacted(DevEnv.names.seedSecret);

  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);

  const session = yield* client
    .post(`${origin}/api/dev/seed-session`, {
      headers: { "x-manotes-dev-seed-secret": Redacted.value(secret) },
      body: HttpBody.jsonUnsafe({ seedId: id }),
    })
    .pipe(
      Effect.retry({ times: 30, schedule: Schedule.spaced("1 second") }),
      Effect.flatMap(decodeSession),
    );

  const random = yield* SecureRandom.SecureRandom;
  const graphPassword = Redacted.make(yield* random.uuidV4());

  const key = yield* GraphEncryption.createGraphKey(Redacted.value(graphPassword));

  const protocol = RpcClient.layerProtocolHttp({
    url: `${origin}/api/rpc/graph-registry`,
    transformClient: HttpClient.mapRequest(HttpClientRequest.bearerToken(session.sessionToken)),
  }).pipe(Layer.provide(RpcSerialization.layerNdjson));

  const registry = yield* RpcClient.make(GraphRegistryRpc, { flatten: true }).pipe(
    Effect.provide(protocol),
  );

  const graph = yield* registry("createGraph", {
    displayName: bundle.sourceGraphDisplayName,
    graphKeyEnvelope: key.envelope,
  });

  yield* Effect.gen(function* () {
    const backups = yield* GraphBackup.Service;
    yield* backups.restore(bundle, NodeTestRuntime.unexpectedFile);
    yield* syncGraph({
      origin,
      token: Redacted.value(session.sessionToken),
      graphId: graph.graphId,
      graphKey: key.graphKey,
    });
  }).pipe(
    Effect.provide(GraphBackup.Service.layer),
    Effect.provide(NodeTestRuntime.dbLayer),
    Effect.provideService(DB.Config, {
      localGraphId: graph.graphId,
      databasePath: ":memory:",
      oplogDatabasePath: ":memory:",
    }),
  );

  yield* DevEntry.write(id, {
    origin: yield* Config.NonEmptyString(DevEnv.names.url),
    sessionToken: session.sessionToken,
    graphId: graph.graphId,
    graphName: graph.displayName,
    graphPassword,
  });

  return id;
});

const Session = Schema.Struct({
  sessionToken: Schema.RedactedFromValue(Schema.String),
});

const decodeSession = HttpClientResponse.schemaBodyJson(Session);

const syncGraph = Effect.fn("SharedScriptsSeed.syncGraph")(function* (input: {
  readonly origin: string;
  readonly token: string;
  readonly graphId: string;
  readonly graphKey: Uint8Array;
}) {
  const statusRef = yield* SubscriptionRef.make(
    new SyncStatusCloud({ mode: "cloud", syncState: "Disconnected", hasPending: false }),
  );

  const syncLayer = Layer.mergeAll(
    GraphSyncEncryption.Service.layer,
    GraphSyncOpLog.Service.layer,
    GraphSync.Service.layer,
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(GraphSyncContext.Context, {
          graphId: input.graphId,
          graphKey: input.graphKey,
          origin: input.origin,
          publishFile: (recordId) => {
            return Effect.fail(
              new GraphSyncMachineErrors.FilePublishFailed({
                recordId,
                cause: "The demo seed does not support file uploads.",
              }),
            );
          },
        }),
        Layer.succeed(Socket.WebSocketConstructor, (url, options) => {
          const client: Socket.WebSocketClientOptions = Predicate.isObject(options)
            ? options
            : { protocols: options };

          return new NodeWS.WebSocket(url, client.protocols, {
            headers: { ...client.headers, authorization: `Bearer ${input.token}` },
          });
        }),
        Layer.succeed(GraphSyncStatus.Ref, statusRef),
      ),
    ),
  );

  yield* Effect.gen(function* () {
    const graphSync = yield* GraphSync.Service;

    const session = graphSync
      .run()
      .pipe(
        Effect.andThen(Effect.fail(new Error("Graph sync session ended before synchronization."))),
        Effect.scoped,
      );

    const ready = SubscriptionRef.changes(statusRef).pipe(
      Stream.filter((status) => status.syncState === "Ready"),
      Stream.runHead,
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new Error("Graph sync status ended before synchronization.")),
          onSome: () => Effect.void,
        }),
      ),
    );

    yield* Effect.raceFirst(session, ready).pipe(
      Effect.timeoutOrElse({
        duration: "1 minute",
        orElse: () => Effect.fail(new Error("Graph sync timed out before synchronization.")),
      }),
    );
  }).pipe(Effect.provide(syncLayer));
});

NodeRuntime.runMain(
  seed.pipe(
    Effect.scoped,
    Effect.tap((id) => Console.log(`Demo graph synced. Open a fresh browser: vp run enter ${id}`)),
    // RPC errors can contain authenticated requests. Keep credentials out of terminal output.
    Effect.catchCause(() => {
      return Effect.fail(
        new Error("Demo seeding failed. Restart dev --seed-type demo to try again."),
      );
    }),
    Effect.provide(NodeServices.layer),
    Effect.provide(NodeCrypto.layer),
    Effect.provide(Reactivity.layer),
    Effect.provide(FetchHttpClient.layer),
  ),
);
