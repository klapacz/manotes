import type { PresetRecordRepo } from "@manotes/shared/preset-record.repo";
import { getRouteApi } from "@tanstack/solid-router";
import { PaneCtx } from "../../lib/record/pane.ctx";
import { Focus } from "./focus";
import { createMemo, createSignal, Show } from "solid-js";
import { MenuQuery } from "../../lib/menu-query";
import { StreamSwitch } from "../../lib/record/stream-switch";
import { useIsMobile } from "../../lib/use-mobile";
import { ChevronsUpDownIcon, PinIcon } from "../icons";
import { CommandList, CommandScroll } from "../ui/command";
import { Picker } from "../ui/picker";
import { Array, flow, Match, Order, pipe } from "effect";

const route = getRouteApi("/$graph/");

const isApple =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform);

type SwitcherChoice = Picker.Choice & {
  readonly stream: StreamSwitch.Choice;
};

export function StreamSwitcher(props: {
  presets: readonly PresetRecordRepo.Def[];
  matched: StreamSwitch.Choice | undefined;
}) {
  const ctx = PaneCtx.use();
  const focus = Focus.use();
  const fid = Focus.useId();
  const navigate = route.useNavigate();
  const [open, setOpen] = createSignal(false);

  Focus.useNode().registerShortcuts([
    {
      key: [["S"]],
      handler: () => {
        setOpen(true);

        return true;
      },
    },
  ]);

  const select = (choice: StreamSwitch.Choice, next: boolean) => {
    const transform = StreamSwitch.switchStream(ctx.pane(), choice, next);
    void navigate(PaneCtx.linkOptions(ctx, transform));

    if (!next) focus.request(fid.pane());
  };

  // Freeze the checked item once closing starts so the checkmark doesn't jump
  // to the newly selected stream during the popover's exit animation.
  const selected = createMemo<string | undefined>((prev) => {
    return open() ? props.matched?.value : prev;
  });

  return (
    <Picker.Root label="Switch stream" open={open()} onOpenChange={setOpen}>
      <Picker.Trigger title="Switch stream (S)">
        <span class="max-w-36 truncate sm:max-w-52">{props.matched?.label ?? "Stream"}</span>
        <ChevronsUpDownIcon class="size-3.5 shrink-0 text-fg-subtle" />
      </Picker.Trigger>
      <Picker.Content
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          focus.request(fid.pane());
        }}
      >
        {(close) => (
          <StreamSwitcherCommands
            presets={props.presets}
            selected={selected()}
            onSelect={(choice, next) => {
              if (next) {
                close(() => select(choice, true));
              } else {
                // Pass a no-op action so Picker suppresses trigger refocus, and
                // navigate immediately while EditorPool.preload yields frame 1
                // (Frame.next) to the GPU-composited popover exit animation.
                close(() => {});
                select(choice, false);
              }
            }}
          />
        )}
      </Picker.Content>
    </Picker.Root>
  );
}

function StreamSwitcherCommands(props: {
  presets: readonly PresetRecordRepo.Def[];
  selected: string | undefined;
  onSelect: (choice: StreamSwitch.Choice, next: boolean) => void;
}) {
  const mobile = useIsMobile();

  const query = createMemo(() => {
    const toChoice = (group: string, groupLabel: string) => {
      return (stream: StreamSwitch.Choice): SwitcherChoice => ({
        icon: Match.value(stream).pipe(
          Match.when({ _tag: "preset", isDefault: true }, () => <PinIcon />),
          Match.orElse(() => undefined),
        ),
        value: stream.value,
        label: stream.label,
        group,
        groupLabel: () => groupLabel,
        stream,
      });
    };

    const presets = pipe(
      Array.sort(props.presets, byDefaultAndTitle),
      Array.map(flow(StreamSwitch.presetChoice, toChoice("presets", "Presets"))),
    );

    const systemChoice = toChoice("system", "System");

    const choices: readonly SwitcherChoice[] = [
      ...presets,
      ...StreamSwitch.systemStreams.map(systemChoice),
      systemChoice(StreamSwitch.branches),
    ];

    return MenuQuery.choices(() => choices);
  });

  return (
    <Picker.Query
      label="Switch stream"
      query={query()}
      selected={props.selected}
      onSelect={(choice, event) => props.onSelect(choice.stream, isNextPane(event))}
    >
      {(items) => (
        <CommandList>
          <CommandScroll>{items}</CommandScroll>
          <Show when={!mobile()}>
            <Picker.Footer>
              <p class="px-2 py-1 text-xs text-fg-subtle">
                Enter to switch · {isApple ? "⌘Enter" : "Ctrl+Enter"} to open next pane
              </p>
            </Picker.Footer>
          </Show>
        </CommandList>
      )}
    </Picker.Query>
  );
}

const byDefaultAndTitle = Order.combine(
  Order.mapInput(
    Order.flip(Order.Boolean), // Default first
    (preset: PresetRecordRepo.Def) => preset.preset_default,
  ),
  Order.mapInput(Order.String, (preset: PresetRecordRepo.Def) => preset.title || "Untitled"),
);

function isNextPane(event: Event): boolean {
  return (
    (event instanceof KeyboardEvent || event instanceof MouseEvent) &&
    (event.metaKey || event.ctrlKey)
  );
}
