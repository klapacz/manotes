// @vitest-environment jsdom
import { Effect } from "effect";
import { expect, it, vi } from "vite-plus/test";
import { AudioMemoRecorder } from "./recorder";

const destroy = vi.fn();

const unsubscribe = vi.fn();

vi.mock("wavesurfer.js", () => ({
  default: {
    create: () => ({
      on(event: string, listener: (error: Error) => void) {
        if (event === "error") queueMicrotask(() => listener(new Error("Unsupported audio")));

        return unsubscribe;
      },
      loadBlob: () => Promise.withResolvers<void>().promise,
      destroy,
    }),
  },
}));

it("releases the player when media fails before metadata arrives", async () => {
  const load = AudioMemoRecorder.makePlayer({
    element: document.createElement("div"),
    blob: new Blob(["invalid audio"]),
  });

  const failure = await Effect.runPromise(load.pipe(Effect.scoped, Effect.flip));

  expect(failure.cause).toEqual(new Error("Unsupported audio"));
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(destroy).toHaveBeenCalledOnce();
});
