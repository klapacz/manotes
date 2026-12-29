import { Effect } from "effect";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { LeaderElection } from "./leader-election";

afterEach(() => vi.unstubAllGlobals());

it("cancels a follower's queued leadership request when detach closes its runtime", async () => {
  const queued = Promise.withResolvers<AbortSignal>();

  vi.stubGlobal("navigator", {
    locks: {
      request: (_name: string, options: { signal: AbortSignal }) => {
        queued.resolve(options.signal);

        return new Promise<void>((_, reject) => {
          options.signal.addEventListener("abort", () => reject(options.signal.reason));
        });
      },
    },
  });

  const signal = await Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.forkScoped(LeaderElection.waitForLeadership("phone"));

      return yield* Effect.promise(() => queued.promise);
    }).pipe(Effect.scoped),
  );

  expect(signal.aborted).toBe(true);
});
