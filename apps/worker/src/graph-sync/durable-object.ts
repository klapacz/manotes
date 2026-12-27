import * as Cloudflare from "@alchemy.run/cloudflare";
import { SqliteClient } from "@effect/sql-sqlite-do";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { Boolean, Cause, Effect, Exit, Predicate } from "effect";
import { HttpServerRequest } from "effect/http";

import { GraphSyncCodec } from "@manotes/shared/graph-sync/contract/codec";
import { GraphSyncMessages } from "@manotes/shared/graph-sync/contract/messages";
import { McpRelayServer } from "../mcp/server.ts";
import { GraphSyncProtocol } from "./protocol.ts";
import { GraphSyncRepo } from "./repo.ts";
import { GraphSyncErrors } from "./errors.ts";
import { RelayCalls } from "./relay-calls.ts";
import { webSocketMessageToUint8Array } from "./websocket-message.ts";

export default class GraphSyncDurableObject extends Cloudflare.DurableObject<GraphSyncDurableObject>()(
  "GraphSyncDurableObject",
  // oxlint-disable-next-line require-yield
  Effect.gen(function* () {
    return Effect.gen(function* () {
      const state = yield* Cloudflare.DurableObjectState;
      const runtime = yield* RuntimeContext;

      // Capture RuntimeContext so `state.getWebSockets()` works from MCP tool calls.
      const relayCalls = yield* RelayCalls.make(
        state.getWebSockets().pipe(Effect.provideService(RuntimeContext, runtime)),
      );

      const mcpHttp = yield* McpRelayServer.makeHttpEffect(relayCalls);

      const layer = SqliteClient.layer({
        db: state.storage.sql.raw,
        spanAttributes: {
          durableObject: "GraphSyncDurableObject",
        },
      });

      yield* state.setHibernatableWebSocketEventTimeout(5_000);

      yield* state.blockConcurrencyWhile(() => {
        return GraphSyncRepo.migrate.pipe(Effect.provide(layer), Effect.orDie);
      });

      const parseWebsocketMessage = Effect.fn(function* (message: string | ArrayBuffer) {
        return yield* GraphSyncCodec.decodeClientMessage(
          webSocketMessageToUint8Array(message),
        ).pipe(
          Effect.catchTag("SchemaError", () => {
            return Effect.fail(
              new GraphSyncErrors.ProtocolViolationError({ reason: "Malformed client message" }),
            );
          }),
        );
      });

      const handleWebSocketFailure = Effect.fn(function* <E>(
        ws: Cloudflare.WebSocket,
        cause: Cause.Cause<GraphSyncErrors.ProtocolViolationError | E>,
      ) {
        const failure = cause.reasons.find(Cause.isFailReason);

        if (
          failure !== undefined &&
          Predicate.isTagged(failure.error, "GraphSyncProtocolViolationError")
        ) {
          yield* Effect.logWarning("Graph sync protocol violation", {
            reason: failure.error.reason,
          });
          yield* ws.close(1002, "Protocol violation");

          return;
        }

        yield* Effect.logError("Graph sync websocket failure", Cause.pretty(cause));
        yield* ws.close(1011, "Internal error");
      });

      const executeWebSocketMessage = Effect.fn(function* (
        message: GraphSyncMessages.SyncClientMessage,
      ) {
        const plan = GraphSyncProtocol.getExecutionPlan(message);

        return yield* Boolean.match(plan.runSerialized, {
          onFalse: () => plan.effect.pipe(Effect.exit),
          onTrue: () => {
            return state.blockConcurrencyWhile(() => {
              return plan.effect.pipe(Effect.provide(layer), Effect.exit);
            });
          },
        });
      });

      const respondToWebSocketMessage = Effect.fn(function* (
        ws: Cloudflare.WebSocket,
        result: GraphSyncProtocol.ResponsePlan,
      ) {
        for (const response of result.reply)
          yield* ws.send(GraphSyncCodec.encodeServerMessageUnsafe(response));

        for (const response of result.broadcast) yield* broadcast(response, ws);
      });

      const broadcast = Effect.fn(function* (
        message: GraphSyncMessages.ServerMessage,
        except: Cloudflare.WebSocket,
      ) {
        const encoded = GraphSyncCodec.encodeServerMessageUnsafe(message);

        for (const socket of yield* state.getWebSockets()) {
          if (socket === except) continue;
          yield* socket
            .send(encoded)
            .pipe(
              Effect.ignoreCause({ log: "Error", message: "Graph sync broadcast send failed" }),
            );
        }
      });

      return {
        fetch: Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;

          // Only accept sync WebSocket upgrades on the authenticated `/api/sync/` path.
          if (
            request.headers.upgrade?.toLowerCase() === "websocket" &&
            new URL(request.url, "http://localhost").pathname.startsWith("/api/sync/")
          ) {
            const [response] = yield* Cloudflare.upgrade();

            return response;
          }

          return yield* mcpHttp;
        }),
        webSocketMessage: Effect.fnUntraced(function* (
          socket: Cloudflare.WebSocket,
          rawMessage: string | ArrayBuffer,
        ) {
          const messageExit = yield* parseWebsocketMessage(rawMessage).pipe(Effect.exit);

          if (Exit.isFailure(messageExit)) {
            yield* handleWebSocketFailure(socket, messageExit.cause);

            return;
          }

          if (Predicate.isTagged(messageExit.value, "RelayPong")) {
            yield* relayCalls.pong(socket, messageExit.value);

            return;
          }

          if (Predicate.isTagged(messageExit.value, "RelayReply")) {
            yield* relayCalls.reply(socket, messageExit.value);

            return;
          }

          const responsePlan = yield* executeWebSocketMessage(messageExit.value);

          if (Exit.isFailure(responsePlan)) {
            yield* handleWebSocketFailure(socket, responsePlan.cause);

            return;
          }

          yield* respondToWebSocketMessage(socket, responsePlan.value);
        }, Effect.provide(layer)),

        // WebSocket errors are opaque values passed through to logging.
        // oxlint-disable-next-line anti-slop/no-unknown-parameters
        webSocketError: Effect.fn(function* (_ws: Cloudflare.WebSocket, error: unknown) {
          yield* Effect.logWarning("Graph sync websocket error", error);
        }),

        webSocketClose: Effect.fn(function* (
          ws: Cloudflare.WebSocket,
          code: number,
          reason: string,
        ) {
          yield* relayCalls.disconnect(ws);
          // Complete the closing handshake so clients do not wait for a socket timeout.
          yield* ws.close(1000, "");
          yield* Effect.logWarning("Graph sync websocket closed", { code, reason });
        }),
      };
    });
  }),
) {}
