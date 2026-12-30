import { Effect } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { onSettled, type ParentProps, Show } from "solid-js";
import { GraphRt } from "../lib";
import { useAtom, useAtomValue } from "../lib/atom-solid";
import { AudioMemoRecorder } from "../lib/audio-memo/recorder";
import type { GraphLayer } from "../lib/graph-access/graph-layer";
import { PauseIcon, PlayIcon } from "./icons";
import { Button } from "./ui/button";
import { toast } from "./ui/sonner";

export function use<E>(load: Effect.Effect<Blob, E, GraphLayer.Services>) {
  const atoms = GraphRt.bind((rt) => {
    const player = rt
      .fn(
        Effect.fn("ComponentsAudioPlayer.loadPlayer")(function* (element: HTMLDivElement) {
          const blob = yield* load;

          return yield* AudioMemoRecorder.makePlayer({ element, blob });
        }),
      )
      .pipe(Atom.setIdleTTL(0));

    const isPlaying = Atom.readable((get) => {
      const result = get(player);

      if (!AsyncResult.isSuccess(result)) return false;

      return get(result.value.isPlaying);
    }).pipe(Atom.setIdleTTL(0));

    const playPause = rt
      .fn(
        Effect.fn("ComponentsAudioPlayer.playPause")(function* (_: void, get: Atom.FnContext) {
          const current = yield* get.result(player);

          return yield* current.playPause.pipe(
            Effect.catch(() => {
              return Effect.sync(() => {
                toast.error("Could not play audio.");
              });
            }),
          );
        }),
      )
      .pipe(Atom.setIdleTTL(0));

    return { player, isPlaying, playPause };
  });

  const [player, start] = useAtom(() => atoms().player);
  const isPlaying = useAtomValue(() => atoms().isPlaying);
  const [, toggle] = useAtom(() => atoms().playPause);

  const durationSeconds = () => {
    const current = player();

    if (AsyncResult.isSuccess(current)) return current.value.durationSeconds;

    return 0;
  };

  return {
    mount: start,
    isPlaying,
    toggle,
    durationSeconds,
    ready: () => AsyncResult.isSuccess(player()),
    failed: () => AsyncResult.isFailure(player()),
  };
}

export function RowBody(props: ParentProps) {
  return <div class="flex items-center gap-2">{props.children}</div>;
}

export function Waveform(props: { mount: (element: HTMLDivElement) => void }) {
  let element: HTMLDivElement | undefined;

  onSettled(() => {
    if (element) props.mount(element);
  });

  return (
    <div
      ref={(node) => {
        element = node;
      }}
      class="text-primary-solid min-w-0 flex-1 h-14"
    />
  );
}

export function Duration(props: { seconds: number }) {
  return (
    <span class="text-xs text-text-muted tabular-nums shrink-0">
      {Math.floor(props.seconds / 60)}:{String(props.seconds % 60).padStart(2, "0")}
    </span>
  );
}

export function Controls(props: ParentProps) {
  return <div class="-mx-2 flex shrink-0 items-center">{props.children}</div>;
}

export function PlayPauseButton(props: { player: ReturnType<typeof use> }) {
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={props.player.isPlaying() ? "Pause audio" : "Play audio"}
      disabled={!props.player.ready()}
      onClick={() => props.player.toggle()}
    >
      <Show when={props.player.isPlaying()} fallback={<PlayIcon class="size-4" />}>
        <PauseIcon class="size-4" />
      </Show>
    </Button>
  );
}

export * as AudioPlayer from "./audio-player";
