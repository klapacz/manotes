import { GraphSyncCodec } from "@manotes/shared/graph-sync/contract/codec";
import { GraphSyncMessages } from "@manotes/shared/graph-sync/contract/messages";
import { Effect, Fiber, Predicate, Queue } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vite-plus/test";
import { PING_TIMEOUT, RELAY_TIMEOUT, RelayCalls, type DeviceSocket } from "./relay-calls.ts";

function makeSocket() {
  const sent = Effect.runSync(Queue.unbounded<GraphSyncMessages.ServerMessage>());

  const socket: DeviceSocket = {
    ws: {},
    send: (frame) => {
      if (Predicate.isString(frame)) return Effect.die("expected binary frame");

      const bytes = frame instanceof Uint8Array ? frame : new Uint8Array(frame);

      return GraphSyncCodec.decodeServerMessage(bytes).pipe(
        Effect.flatMap((message) => Queue.offer(sent, message)),
        Effect.asVoid,
        Effect.orDie,
      );
    },
  };

  return { socket, next: Queue.take(sent), remaining: Queue.size(sent) };
}

describe("RelayCalls", () => {
  it("sends the script only to the first matching responder and accepts only its reply", async () => {
    const first = makeSocket();
    const second = makeSocket();
    const outsider = makeSocket();
    const requestId = "req-1";
    const ping = new GraphSyncMessages.RelayPing({ requestId });
    const pong = new GraphSyncMessages.RelayPong({ requestId });

    const answer = await Effect.runPromise(
      Effect.gen(function* () {
        const calls = yield* RelayCalls.make(Effect.succeed([first.socket, second.socket]));

        const pending = yield* calls
          .send({ requestId, envelope: "enc-req" })
          .pipe(Effect.forkChild);

        expect(yield* first.next).toEqual(ping);
        expect(yield* second.next).toEqual(ping);

        yield* calls.pong(first.socket, new GraphSyncMessages.RelayPong({ requestId: "other" }));
        yield* calls.pong(outsider.socket, pong);
        yield* calls.pong(second.socket, pong);
        yield* calls.pong(first.socket, pong);

        expect(yield* second.next).toEqual(
          new GraphSyncMessages.RelayRequest({ requestId, envelope: "enc-req" }),
        );

        yield* calls.disconnect(first.socket);
        yield* calls.reply(
          first.socket,
          new GraphSyncMessages.RelayReply({ requestId, envelope: "wrong" }),
        );
        yield* calls.reply(
          second.socket,
          new GraphSyncMessages.RelayReply({ requestId, envelope: "enc-ans" }),
        );

        const result = yield* Fiber.join(pending);
        expect(yield* first.remaining).toBe(0);
        expect(yield* second.remaining).toBe(0);

        return result;
      }),
    );

    expect(answer).toBe("enc-ans");
  });

  it("keeps probing when a stale socket throws on send", async () => {
    const stale: DeviceSocket = { ws: {}, send: () => Effect.die("closed") };
    const device = makeSocket();
    const requestId = "req-1";

    await Effect.runPromise(
      Effect.gen(function* () {
        const calls = yield* RelayCalls.make(Effect.succeed([stale, device.socket]));
        const pending = yield* calls.send({ requestId, envelope: "enc" }).pipe(Effect.forkChild);

        yield* device.next;
        yield* calls.pong(device.socket, new GraphSyncMessages.RelayPong({ requestId }));
        yield* device.next;
        yield* calls.reply(
          device.socket,
          new GraphSyncMessages.RelayReply({ requestId, envelope: "ans" }),
        );

        expect(yield* Fiber.join(pending)).toBe("ans");
      }),
    );
  });

  it("sends no script when the probe times out, even after a late pong", async () => {
    const device = makeSocket();
    const requestId = "req-1";

    await Effect.runPromise(
      Effect.gen(function* () {
        const calls = yield* RelayCalls.make(Effect.succeed([device.socket]));

        const pending = yield* calls
          .send({ requestId, envelope: "enc" })
          .pipe(Effect.flip, Effect.forkChild);

        expect(yield* device.next).toEqual(new GraphSyncMessages.RelayPing({ requestId }));
        yield* TestClock.adjust(PING_TIMEOUT);
        const error = yield* Fiber.join(pending);
        expect(error.reason).toBe("NoDevice");

        yield* calls.pong(device.socket, new GraphSyncMessages.RelayPong({ requestId }));
        expect(yield* device.remaining).toBe(0);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });

  it("refuses immediately when no device is connected or on duplicate requestId", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const empty = yield* RelayCalls.make(Effect.succeed([]));

        const noDevice = yield* empty
          .send({ requestId: "req-1", envelope: "enc" })
          .pipe(Effect.flip);

        expect(noDevice.reason).toBe("NoDevice");

        const device = makeSocket();
        const calls = yield* RelayCalls.make(Effect.succeed([device.socket]));

        const pending = yield* calls
          .send({ requestId: "req-0", envelope: "enc" })
          .pipe(Effect.forkChild);

        yield* device.next;

        const dup = yield* calls.send({ requestId: "req-0", envelope: "enc" }).pipe(Effect.flip);
        expect(dup.reason).toBe("Duplicate");

        yield* Fiber.interrupt(pending);
      }),
    );
  });

  it("fails immediately when the assigned socket disconnects", async () => {
    const device = makeSocket();

    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const calls = yield* RelayCalls.make(Effect.succeed([device.socket]));

        const pending = yield* calls
          .send({ requestId: "req-1", envelope: "enc" })
          .pipe(Effect.flip, Effect.forkChild);

        yield* device.next;
        yield* calls.pong(device.socket, new GraphSyncMessages.RelayPong({ requestId: "req-1" }));
        yield* device.next;
        yield* calls.disconnect({ ws: device.socket.ws, send: device.socket.send });

        return yield* Fiber.join(pending);
      }),
    );

    expect(error.reason).toBe("Disconnected");
  });

  it("times out after RELAY_TIMEOUT if no reply arrives", async () => {
    const device = makeSocket();

    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const calls = yield* RelayCalls.make(Effect.succeed([device.socket]));

        const pending = yield* calls
          .send({ requestId: "req-1", envelope: "enc" })
          .pipe(Effect.flip, Effect.forkChild);

        yield* device.next;
        yield* calls.pong(device.socket, new GraphSyncMessages.RelayPong({ requestId: "req-1" }));
        yield* device.next;
        yield* TestClock.adjust(RELAY_TIMEOUT);

        return yield* Fiber.join(pending);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(error.reason).toBe("Timeout");
  });
});
