import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { DB } from "@manotes/shared/db.service";
import { Context, Effect, Fiber, Layer, Option, Queue, Stream, SubscriptionRef } from "effect";
import { AsyncResult, Atom, AtomRegistry, Reactivity } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { NodeTestRuntime } from "../../../packages/shared/test/node-runtime";
import { FileSync } from "../src/lib/file-sync";
import { ManagedRt } from "../src/lib/managed-rt";
import { GraphAccessCommands } from "../src/lib/graph-access/commands";
import { GraphAccessCommandsSync } from "../src/lib/graph-access/commands/sync";
import { GraphAccessErrors } from "../src/lib/graph-access/errors";
import { GraphAccessRt } from "../src/lib/graph-access/graph-access-rt";
import { GraphRtLock } from "../src/lib/graph-access/graph-rt-lock";
import { GraphRtManager } from "../src/lib/graph-access/graph-rt-manager";
import { KeyStore } from "../src/lib/graph-access/key-store/service";
import { LocalRegistry } from "../src/lib/graph-access/local-registry";
import { SessionService } from "../src/lib/graph-access/session/service";

vi.mock("../src/lib/graph-access/graph-layer", () => ({
  GraphLayer: { make: () => Layer.empty },
}));

vi.mock("../src/lib/graph-access/graph-database", () => ({
  GraphDatabase: { layer: () => testLayer },
}));

const session = { accountId: "demo", email: "demo@example.com" };

const localGraphId = "phone";

const graphKey = new Uint8Array(32).fill(7);

const envelope = {
  version: 0,
  iterations: 1,
  salt: new Uint8Array(16),
  wrappingIv: new Uint8Array(12),
  wrappedGraphKey: new Uint8Array(48),
} as const;

const setup = Effect.gen(function* () {
  yield* LocalRegistry.Repo.migrate;

  const cloud = LocalRegistry.Schema.CloudRecord.make({
    localGraphId,
    mode: "cloud",
    displayName: "demo",
    status: "active",
    accountId: "demo",
    graphId: "graph",
    graphKeyEnvelope: envelope,
  });

  yield* LocalRegistry.Repo.insertGraph(cloud);
  const keys = yield* KeyStore.Service.make;
  yield* keys.set(envelope, graphKey);
  const manager = yield* GraphRtManager.Service.make;

  const states = Stream.unwrap(manager.findReactive(localGraphId)).pipe(
    Stream.provideService(KeyStore.Service, keys),
  );

  const commands = yield* GraphAccessCommandsSync.Service.make.pipe(
    Effect.provideService(GraphRtManager.Service, manager),
    Effect.provideService(KeyStore.Service, keys),
  );

  return {
    cloud,
    keys,
    manager,
    states,
    commands,
    detach: commands.detach({ localGraphId, allowPendingDownloads: false }),
  };
});

const signedIn = SessionService.Service.of({
  get: Effect.succeed(session),
  find: Effect.succeed(Option.some(session)),
  refresh: Effect.void,
  stream: { get: Stream.succeed(session), find: Stream.succeed(Option.some(session)) },
});

const testLayer = NodeTestRuntime.dbLayer.pipe(
  Layer.provideMerge(
    Layer.succeed(DB.Config, {
      localGraphId,
      databasePath: ":memory:",
      oplogDatabasePath: ":memory:",
    }),
  ),
  Layer.provide(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
  Layer.merge(Layer.succeed(AtomRegistry.AtomRegistry, AtomRegistry.make())),
);

const waitForOpen = Effect.promise(() => {
  return vi.waitFor(async () => {
    const locks = await navigator.locks.query();
    expect(locks.pending?.some((lock) => lock.name === GraphRtLock.lockName(localGraphId))).toBe(
      true,
    );
  });
});

it("opens only the local graph when detach finishes during a reactive lookup", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const { states } = yield* setup;

      const release = yield* GraphRtLock.acquireExclusive(localGraphId);
      const lookup = states.pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));
      const opening = yield* Effect.forkScoped(lookup);
      yield* waitForOpen;

      // Another tab detaches the graph. This tab still has its cloud key in memory.
      const detached = yield* LocalRegistry.Repo.updateGraph({
        localGraphId,
        displayName: "demo",
        status: "active",
        mode: "local",
        graphId: null,
        accountId: null,
        graphKeyEnvelope: null,
      });

      yield* release;

      const first = yield* Fiber.join(opening);
      expect(GraphRtManager.State.$is("Ready")(first)).toBe(true);
      expect(first).toMatchObject({ record: detached });
    }).pipe(
      Effect.scoped,
      Effect.provideService(SessionService.Service, signedIn),
      Effect.provide(testLayer),
    ),
  );
});

it.each(["find", "findReactive"])(
  "%s resolves the graph under the runtime lock",
  async (method) => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { cloud, keys, manager, states, detach } = yield* setup;

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* GraphRtLock.acquireShared(localGraphId);
            expect(yield* Effect.flip(detach)).toBeInstanceOf(GraphAccessErrors.GraphInUse);
            expect(yield* LocalRegistry.Repo.findGraph({ localGraphId })).toEqual(
              Option.some(cloud),
            );
            expect(yield* keys.get(envelope)).toEqual(Option.some(graphKey));
          }),
        );

        const reactive = states.pipe(Stream.runHead, Effect.flatMap(Effect.fromOption));

        const snapshot = manager
          .find(localGraphId)
          .pipe(Effect.provideService(KeyStore.Service, keys));

        const lookup = method === "find" ? snapshot : reactive;

        // A queued open must use the latest record and key when the exclusive lock is released.
        const release = yield* GraphRtLock.acquireExclusive(localGraphId);
        const waiting = yield* Effect.forkScoped(lookup);
        yield* waitForOpen;

        const renamed = yield* LocalRegistry.Repo.renameGraph({
          localGraphId,
          displayName: "updated",
        });

        yield* keys.remove(envelope);
        yield* release;

        const locked = yield* Fiber.join(waiting);
        expect(GraphRtManager.State.$is("Locked")(locked)).toBe(true);
        expect(locked).toMatchObject({ record: renamed });
        yield* Effect.scoped(GraphRtLock.tryAcquireExclusive(localGraphId));

        yield* keys.set(envelope, graphKey);
        expect(yield* lookup).toMatchObject({ record: renamed });

        const blocked = yield* Effect.scoped(
          Effect.flip(GraphRtLock.tryAcquireExclusive(localGraphId)),
        );

        expect(blocked).toBeInstanceOf(GraphAccessErrors.GraphInUse);

        // Leave the graph route and detach before the registry's default idle timeout.
        const services = (yield* Effect.context()).pipe(
          Context.add(GraphRtManager.Service, manager),
          Context.add(KeyStore.Service, keys),
        );

        const registry = AtomRegistry.make({
          defaultIdleTTL: 400,
          initialValues: [[GraphAccessRt.atom, AsyncResult.success(services)]],
        });

        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const state = GraphAccessRt.graphState(Atom.make(localGraphId));
        const unmount = registry.mount(state);
        yield* AtomRegistry.getResult(registry, state);
        unmount();
        // Let the registry process unmount before the next user action.
        yield* Effect.yieldNow;
        expect(registry.getNodes().has(state)).toBe(false);

        expect(yield* detach).toMatchObject({ mode: "local", graphId: null });
        expect(yield* keys.get(envelope)).toEqual(Option.none());
        expect(yield* manager.getCached(localGraphId)).toEqual(Option.none());
        yield* Effect.scoped(GraphRtLock.tryAcquireExclusive(localGraphId));
      }).pipe(
        Effect.scoped,
        Effect.provideService(SessionService.Service, signedIn),
        Effect.provide(testLayer),
      ),
    );
  },
);

it("continues watching while locked or missing without blocking exclusive access", async () => {
  const sessions = await Effect.runPromise(SubscriptionRef.make(Option.some(session)));

  await Effect.runPromise(
    Effect.gen(function* () {
      const { keys, states } = yield* setup;

      const queue = yield* Stream.toQueue(states, { capacity: "unbounded" });

      const next = Queue.take(queue).pipe(Effect.map((state) => state._tag));
      const exclusive = Effect.scoped(GraphRtLock.tryAcquireExclusive(localGraphId));

      expect(yield* next).toBe("Ready");
      yield* keys.remove(envelope);
      expect(yield* next).toBe("Locked");
      yield* exclusive;

      // Simulate the browser's SQLite update hook for remembered keys and graph changes.
      yield* keys.remember(envelope, graphKey);
      yield* Reactivity.invalidate(["graphs"]);
      expect(yield* next).toBe("Ready");

      yield* SubscriptionRef.set(sessions, Option.none());
      expect(yield* next).toBe("Missing");
      yield* exclusive;
      yield* SubscriptionRef.set(sessions, Option.some(session));
      expect(yield* next).toBe("Ready");

      yield* LocalRegistry.Repo.forgetRememberedKey({ envelope });
      yield* Reactivity.invalidate(["graphs"]);
      expect(yield* next).toBe("Locked");
      yield* keys.set(envelope, graphKey);
      expect(yield* next).toBe("Ready");

      const blocked = yield* Effect.flip(exclusive);
      expect(blocked).toBeInstanceOf(GraphAccessErrors.GraphInUse);
    }).pipe(
      Effect.scoped,
      Effect.provideService(SessionService.Service, {
        get: Effect.succeed(session),
        find: SubscriptionRef.get(sessions),
        refresh: Effect.void,
        stream: { get: Stream.succeed(session), find: SubscriptionRef.changes(sessions) },
      }),
      Effect.provide(testLayer),
    ),
  );
});

it("keeps the graph attached until pending downloads are acknowledged", async () => {
  const check = vi.spyOn(FileSync, "hasPendingDownloads").mockReturnValue(Effect.succeed(true));

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const graph = yield* setup;

        expect(yield* Effect.flip(graph.detach)).toBeInstanceOf(GraphAccessErrors.PendingDownloads);
        expect(yield* LocalRegistry.Repo.findGraph({ localGraphId })).toEqual(
          Option.some(graph.cloud),
        );
        expect(yield* graph.keys.get(envelope)).toEqual(Option.some(graphKey));

        const detached = yield* graph.commands.detach({
          localGraphId,
          allowPendingDownloads: true,
        });

        expect(detached.mode).toBe("local");
        expect(yield* graph.keys.get(envelope)).toEqual(Option.none());
      }).pipe(
        Effect.scoped,
        Effect.provideService(SessionService.Service, signedIn),
        Effect.provide(testLayer),
      ),
    );
  } finally {
    check.mockRestore();
  }
});

it("keeps watching the graph through detach and local deletion", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const { keys, states, detach } = yield* setup;
      yield* keys.remove(envelope);

      const queue = yield* Stream.toQueue(states, { capacity: "unbounded" });
      const next = Queue.take(queue);
      const locked = yield* next;
      expect(GraphRtManager.State.$is("Locked")(locked)).toBe(true);

      const detached = yield* detach;
      expect(yield* next).toMatchObject({ record: detached });

      yield* LocalRegistry.Repo.markGraphDeleting({ localGraphId });
      yield* Reactivity.invalidate(["graphs"]);
      expect(yield* next).toEqual(GraphRtManager.State.Missing());

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* GraphRtLock.tryAcquireExclusive(localGraphId);
          yield* LocalRegistry.Repo.deleteLocalGraph({ localGraphId });
        }),
      );
      yield* Reactivity.invalidate(["graphs"]);
      expect(yield* next).toEqual(GraphRtManager.State.Missing());

      yield* LocalRegistry.Repo.insertGraph(detached);
      yield* Reactivity.invalidate(["graphs"]);
      expect(yield* next).toMatchObject({ record: detached });
    }).pipe(
      Effect.scoped,
      Effect.provideService(SessionService.Service, signedIn),
      Effect.provide(testLayer),
    ),
  );
});

it("releases this tab's lock even when the registry retains an idle atom", async () => {
  const localGraphId = "cached";
  const registry = AtomRegistry.make({ defaultIdleTTL: 400 });

  await Effect.runPromise(
    Effect.gen(function* () {
      const layer = Layer.effectDiscard(GraphRtLock.acquireShared(localGraphId));
      const rt = yield* ManagedRt.createScoped(layer);
      const atom = rt.atom.atom(Effect.succeed("ready"));
      const unmount = registry.mount(atom);
      yield* AtomRegistry.getResult(registry, atom);
      unmount();

      yield* rt.dispose;
      yield* Effect.scoped(GraphRtLock.tryAcquireExclusive(localGraphId));
    }).pipe(Effect.ensuring(Effect.sync(() => registry.dispose()))),
  );
});

it("keeps detach results separate for each graph", () => {
  const phone = GraphAccessCommands.Atom.detach("phone");
  expect(GraphAccessCommands.Atom.detach("phone")).toBe(phone);
  expect(GraphAccessCommands.Atom.detach("tablet")).not.toBe(phone);
});
