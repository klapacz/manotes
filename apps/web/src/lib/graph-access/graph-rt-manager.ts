import {
  Data,
  Effect,
  Equal,
  HashMap,
  Layer,
  Option,
  RcMap,
  SynchronizedRef,
  Context,
  Match,
} from "effect";
import { GraphAccessResolution } from "./resolution/service";
import { GraphLayer } from "./graph-layer";
import { ManagedRt } from "../managed-rt";
import { GraphRtFingerprint } from "./graph-rt-fingerprint";
import { GraphRtLock } from "./graph-rt-lock";
import { LocalRegistry } from "./local-registry";
import { SessionService } from "./session/service";

export type Rt = ManagedRt.Rt<GraphLayer.Services, GraphLayer.Error>;

export type State = Data.TaggedEnum<{
  Missing: {};
  Locked: { record: LocalRegistry.Schema.CloudRecord };
  Ready: { record: LocalRegistry.Schema.Record; rt: Rt };
}>;

export const State = Data.taggedEnum<State>();

export class Service extends Context.Service<Service>()("GraphRtManager.Service", {
  make: Effect.gen(function* () {
    type Entry = { fingerprint: GraphRtFingerprint.Fingerprint; rt: Rt };

    const sessionService = yield* SessionService.Service;
    const ref = yield* SynchronizedRef.make(HashMap.empty<string, Entry>());
    const locks = yield* RcMap.make({ lookup: GraphRtLock.acquireShared });

    const getCached = Effect.fn("GraphRtManager.getCached")(function* (localGraphId: string) {
      const entries = yield* SynchronizedRef.get(ref);

      return HashMap.get(entries, localGraphId);
    });

    const remove = Effect.fn("GraphRtManager.remove")(function* (localGraphId: string) {
      const removed = yield* SynchronizedRef.modify(ref, (entries) => {
        const existing = HashMap.get(entries, localGraphId);

        return [existing, HashMap.remove(entries, localGraphId)] as const;
      });

      if (Option.isSome(removed)) yield* removed.value.rt.dispose;
    });

    const clear = Effect.fn("GraphRtManager.clear")(function* () {
      const entries = yield* SynchronizedRef.modify(ref, (current) => {
        const existing = globalThis.Array.from(HashMap.values(current));

        return [existing, HashMap.empty<string, Entry>()] as const;
      });

      yield* Effect.all(
        entries.map((entry) => entry.rt.dispose),
        { concurrency: "unbounded", discard: true },
      );
    });

    yield* Effect.addFinalizer(() => clear());

    const find = (localGraphId: string) => {
      return open(localGraphId, GraphAccessResolution.find(localGraphId));
    };

    const open = Effect.fn("GraphRtManager.open")(function* (
      localGraphId: string,
      read: ReturnType<typeof GraphAccessResolution.find>,
    ) {
      // Detach can change the graph from cloud to local while we wait for this lock.
      yield* RcMap.get(locks, localGraphId);
      const resolution = yield* read;

      if (GraphAccessResolution.Resolution.$is("Missing")(resolution)) {
        yield* remove(localGraphId);

        return State.Missing();
      }

      if (GraphAccessResolution.Resolution.$is("CloudLocked")(resolution)) {
        yield* remove(localGraphId);

        return State.Locked({ record: resolution.record });
      }

      return yield* makeReadyState(resolution);
    }, Effect.scoped);

    const makeReadyState = Effect.fn("GraphRtManager.makeReadyState")(function* (
      resolution: GraphAccessResolution.ResolutionReady,
    ) {
      const fingerprint = yield* GraphRtFingerprint.create(resolution);

      const next = yield* SynchronizedRef.modifyEffect(ref, (entries) => {
        return Effect.gen(function* () {
          const existing = HashMap.get(entries, resolution.record.localGraphId);

          if (Option.isSome(existing) && Equal.equals(existing.value.fingerprint, fingerprint)) {
            return [{ rt: existing.value.rt, previous: Option.none<Entry>() }, entries] as const;
          }

          const layer = GraphLayer.make({
            localGraphId: resolution.record.localGraphId,
            displayName: resolution.record.displayName,
            graphSyncConfig: Match.value(resolution).pipe(
              Match.tagsExhaustive({
                Local: () => ({ mode: "local" as const }),
                CloudUnlocked: (resolution) => ({
                  mode: "cloud" as const,
                  graphId: resolution.record.graphId,
                  graphKey: resolution.graphKey,
                }),
              }),
            ),
            sessionService,
          });

          // Retain the same lock until the runtime closes, after open releases its own reference.
          const lock = Layer.effectDiscard(RcMap.get(locks, resolution.record.localGraphId));
          const rt = yield* ManagedRt.createScoped(layer.pipe(Layer.provide(lock)));

          return [
            { rt, previous: existing },
            HashMap.set(entries, resolution.record.localGraphId, { fingerprint, rt }),
          ] as const;
        });
      });

      if (Option.isSome(next.previous)) yield* next.previous.value.rt.dispose;

      return State.Ready({ record: resolution.record, rt: next.rt });
    });

    const findReactive = Effect.fn("GraphRtManager.findReactive")((localGraphId: string) => {
      return Effect.succeed(
        GraphAccessResolution.findReactiveWith(localGraphId, (read) => open(localGraphId, read)),
      );
    });

    return {
      getCached,
      remove,
      clear,
      findReactive,
      find,
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(SessionService.Service.layer),
  );
}

export * as GraphRtManager from "./graph-rt-manager";
