import { Effect } from "effect";
import { acquireWebLock } from "../web-lock";

export const acquireShared = Effect.fn("GraphRtLock.acquireShared")(function* (
  localGraphId: string,
) {
  return yield* acquireWebLock({
    lockName: lockName(localGraphId),
    mode: "shared",
  });
});

export const acquireExclusive = Effect.fn("GraphRtLock.acquireExclusive")(function* (
  localGraphId: string,
) {
  return yield* acquireWebLock({
    lockName: lockName(localGraphId),
    mode: "exclusive",
  });
});

export const lockName = (localGraphId: string) => `graph-runtime-${localGraphId}`;

export * as GraphRtLock from "./graph-rt-lock";
