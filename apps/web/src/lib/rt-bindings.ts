import type { Stream } from "effect";
import type { Atom } from "effect/reactivity";
import type { Accessor } from "solid-js";
import { createEffectStream } from "./atom-bridge";
import type { ManagedRt } from "./managed-rt";

export type Rt<R, ER> = Pick<ManagedRt.Rt<R, ER>, "atom" | "runFork">;

export function make<R, ER>(use: () => Accessor<Rt<R, ER>>) {
  function bind<T>(create: (rt: Atom.AtomRuntime<R, ER>) => T) {
    const cache = new WeakMap<Atom.AtomRuntime<R, ER>, T>();

    return () => {
      const rt = use()().atom;
      const cached = cache.get(rt);

      if (cached !== undefined) return cached;

      const bound = create(rt);
      cache.set(rt, bound);

      return bound;
    };
  }

  function useStream<A, E>(
    stream: Accessor<Stream.Stream<A, E, R>>,
    options?: { readonly deferred?: boolean },
  ): Accessor<A> {
    return createEffectStream(use(), stream, options);
  }

  return { bind, useStream };
}

export * as RtBindings from "./rt-bindings";
