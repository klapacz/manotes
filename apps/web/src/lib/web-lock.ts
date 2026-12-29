import { Effect, Option } from "effect";

// eslint-disable-next-line anti-slop/no-unknown-parameters -- Promise rejection values are unknown; this guard checks for an abort DOMException.
function isAbortError(error: unknown) {
  return error instanceof DOMException && error.name === "AbortError";
}

function makeLockHold(released: () => Promise<void>) {
  // Returning a promise from the callback keeps the lock held until it resolves.
  const { promise: hold, resolve } = Promise.withResolvers<void>();

  // An immediate exclusive request must not race the previous lock's release.
  const release = Effect.promise(() => {
    resolve();

    return released();
  });

  return { hold, release };
}

export const acquireWebLock = Effect.fn("WebLock.acquire")(function* ({
  lockName,
  mode,
}: {
  lockName: string;
  mode: LockMode;
}) {
  return yield* Effect.acquireRelease(
    Effect.callback<Effect.Effect<void>>((resume, signal) => {
      const request: Promise<void> = navigator.locks
        .request(lockName, { mode, signal }, async (lock) => {
          // A grant can already be queued when the waiting fiber is interrupted.
          if (signal.aborted) return;

          if (!lock) {
            return resume(Effect.die(new Error(`Web Locks returned null lock for ${lockName}.`)));
          }

          const lockHold = makeLockHold(() => request);
          resume(Effect.succeed(lockHold.release));

          return lockHold.hold;
        })
        .catch((error) => {
          if (isAbortError(error)) return resume(Effect.interrupt);
          resume(Effect.die(error));
        });
    }),
    (release) => release,
    // Closing a follower runtime must cancel its wait for the leader tab.
    { interruptible: true },
  );
});

export const tryAcquireExclusiveWebLock = Effect.fn("WebLock.tryAcquire")(function* ({
  lockName,
}: {
  lockName: string;
}) {
  return yield* Effect.acquireRelease(
    Effect.callback<Option.Option<Effect.Effect<void>>>((resume) => {
      const request: Promise<void> = navigator.locks
        .request(lockName, { ifAvailable: true, mode: "exclusive" }, async (lock) => {
          if (!lock) return resume(Effect.succeed(Option.none()));

          const lockHold = makeLockHold(() => request);
          resume(Effect.succeed(Option.some(lockHold.release)));

          return lockHold.hold;
        })
        .catch((error) => {
          if (isAbortError(error)) return resume(Effect.interrupt);
          resume(Effect.die(error));
        });
    }),
    Option.match({
      onNone: () => Effect.void,
      onSome: (release) => release,
    }),
  );
});
