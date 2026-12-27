import type * as Cloudflare from "@alchemy.run/cloudflare";
import { GraphSyncCodec } from "@manotes/shared/graph-sync/contract/codec";
import { GraphSyncMessages } from "@manotes/shared/graph-sync/contract/messages";
import { Array, Data, Duration, Effect, HashSet, Match, Predicate, PubSub, Ref } from "effect";

export interface DeviceSocket {
  // Alchemy creates a new wrapper for each callback on the same underlying WebSocket.
  readonly ws: object;
  readonly send: Cloudflare.WebSocket["send"];
}

export const PING_TIMEOUT = Duration.seconds(3);

export const RELAY_TIMEOUT = Duration.seconds(30);

export type SendReason = "Duplicate" | "NoDevice" | "SendFailed" | "Disconnected" | "Timeout";

export class SendError extends Data.TaggedError("GraphSyncRelayCalls.SendError")<{
  readonly reason: SendReason;
}> {}

export type Registry = Effect.Success<ReturnType<typeof make>>;

type RelayEvent = Data.TaggedEnum<{
  Pong: { readonly socket: DeviceSocket; readonly requestId: string };
  Reply: { readonly socket: DeviceSocket; readonly requestId: string; readonly envelope: string };
  Disconnected: { readonly socket: DeviceSocket };
}>;

const RelayEvent = Data.taggedEnum<RelayEvent>();

export const make = Effect.fn("GraphSyncRelayCalls.make")(function* (
  sockets: Effect.Effect<ReadonlyArray<DeviceSocket>>,
) {
  const events = yield* PubSub.unbounded<RelayEvent>();
  const active = yield* Ref.make(HashSet.empty<string>());

  const claimRequestId = (requestId: string) => {
    return Effect.acquireRelease(
      Ref.modify(active, (ids) => {
        if (HashSet.has(ids, requestId)) return [false, ids] as const;

        return [true, HashSet.add(ids, requestId)] as const;
      }).pipe(
        Effect.filterOrFail(
          (claimed) => claimed,
          () => new SendError({ reason: "Duplicate" }),
        ),
      ),
      () => Ref.update(active, HashSet.remove(requestId)),
    );
  };

  const selectDevice = Effect.fn("GraphSyncRelayCalls.selectDevice")(function* (input: {
    readonly requestId: string;
    readonly subscription: PubSub.Subscription<RelayEvent>;
  }) {
    const connected = yield* sockets;

    if (connected.length === 0) return yield* new SendError({ reason: "NoDevice" });

    const ping = GraphSyncCodec.encodeServerMessageUnsafe(
      new GraphSyncMessages.RelayPing({ requestId: input.requestId }),
    );

    // A stale socket can throw on send. Keep probing the other devices.
    yield* Effect.forEach(
      connected,
      (socket) => {
        return socket
          .send(ping)
          .pipe(Effect.ignoreCause({ log: "Warn", message: "Failed to ping relay device" }));
      },
      { discard: true },
    );

    const pong = yield* PubSub.take(input.subscription).pipe(
      Effect.repeat({
        until: (event) => {
          if (!Predicate.isTagged(event, "Pong") || event.requestId !== input.requestId) {
            return false;
          }

          return Array.some(connected, (socket) => socket.ws === event.socket.ws);
        },
      }),
      Effect.timeoutOrElse({
        duration: PING_TIMEOUT,
        orElse: () => Effect.fail(new SendError({ reason: "NoDevice" })),
      }),
    );

    return pong.socket;
  });

  const send = Effect.fn("GraphSyncRelayCalls.send")(function* (input: {
    readonly requestId: string;
    readonly envelope: string;
  }) {
    yield* claimRequestId(input.requestId);

    // Keep one subscription across both steps so a fast disconnect cannot be missed.
    const subscription = yield* PubSub.subscribe(events);
    const target = yield* selectDevice({ requestId: input.requestId, subscription });

    // Only the winner receives the script. Once sent, it may run even if we lose the reply.
    const frame = GraphSyncCodec.encodeServerMessageUnsafe(
      new GraphSyncMessages.RelayRequest(input),
    );

    yield* target.send(frame).pipe(Effect.mapError(() => new SendError({ reason: "SendFailed" })));

    const response = yield* PubSub.take(subscription).pipe(
      Effect.repeat({
        until: (event) => {
          if (event.socket.ws !== target.ws) return false;

          return Match.value(event).pipe(
            Match.tagsExhaustive({
              Pong: () => false,
              Reply: (reply) => reply.requestId === input.requestId,
              Disconnected: () => true,
            }),
          );
        },
      }),
      Effect.timeoutOrElse({
        duration: RELAY_TIMEOUT,
        orElse: () => Effect.fail(new SendError({ reason: "Timeout" })),
      }),
    );

    if (Predicate.isTagged(response, "Reply")) return response.envelope;

    return yield* new SendError({ reason: "Disconnected" });
  }, Effect.scoped);

  const pong = Effect.fn("GraphSyncRelayCalls.pong")(function* (
    socket: DeviceSocket,
    message: GraphSyncMessages.RelayPong,
  ) {
    yield* PubSub.publish(events, RelayEvent.Pong({ socket, requestId: message.requestId }));
  });

  const reply = Effect.fn("GraphSyncRelayCalls.reply")(function* (
    socket: DeviceSocket,
    message: GraphSyncMessages.RelayReply,
  ) {
    yield* PubSub.publish(
      events,
      RelayEvent.Reply({ socket, requestId: message.requestId, envelope: message.envelope }),
    );
  });

  const disconnect = Effect.fn("GraphSyncRelayCalls.disconnect")(function* (socket: DeviceSocket) {
    yield* PubSub.publish(events, RelayEvent.Disconnected({ socket }));
  });

  return { send, pong, reply, disconnect };
});

export * as RelayCalls from "./relay-calls.ts";
