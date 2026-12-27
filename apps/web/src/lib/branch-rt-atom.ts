import type { Stream } from "effect";
import type { Accessor } from "solid-js";
import { createEffectStream } from "./atom-bridge";
import { createBindRt } from "./rt-atom";
import { BranchRuntimeContext } from "./graph-access/branch-runtime-context";
import type { BranchRuntime } from "./graph-access/branch-runtime";

export const bindBranchRt = createBindRt(() => BranchRuntimeContext.use()().atom);

export function useBranchStream<A, E>(
  stream: Accessor<Stream.Stream<A, E, BranchRuntime.Services>>,
  options?: { readonly deferred?: boolean },
): Accessor<A> {
  return createEffectStream(BranchRuntimeContext.use(), stream, options);
}
