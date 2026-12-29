import { Effect } from "effect";
import { acquireWebLock, tryAcquireExclusiveWebLock } from "../web-lock";
import { GraphAccessErrors } from "./errors";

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

export const tryAcquireExclusive = Effect.fn("GraphRtLock.tryAcquireExclusive")(function* (
  localGraphId: string,
) {
  const lock = yield* tryAcquireExclusiveWebLock({ lockName: lockName(localGraphId) });

  return yield* Effect.fromOption(lock, () => new GraphAccessErrors.GraphInUse({ localGraphId }));
});

export const lockName = (localGraphId: string) => `graph-runtime-${localGraphId}`;

export * as GraphRtLock from "./graph-rt-lock";
