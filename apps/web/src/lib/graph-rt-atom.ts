import type { Stream } from "effect";
import type { Accessor } from "solid-js";
import { createEffectStream } from "./atom-bridge";
import { createBindRt } from "./rt-atom";
import { GraphRuntimeContext } from "./graph-access/graph-runtime/context";
import type { RuntimeContext } from "./graph-access/graph-runtime/manager";

export const bindGraphRt = createBindRt(() => GraphRuntimeContext.use()().runtime.atom);

export function useGraphStream<A, E>(
  stream: Accessor<Stream.Stream<A, E, RuntimeContext>>,
  options?: { readonly deferred?: boolean },
): Accessor<A> {
  const graph = GraphRuntimeContext.use();

  return createEffectStream(() => graph().runtime, stream, options);
}
