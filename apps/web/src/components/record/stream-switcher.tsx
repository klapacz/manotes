import type { PresetRecordRepo } from "@manotes/shared/preset-record.repo";
import { getRouteApi } from "@tanstack/solid-router";
import { PaneCtx } from "../../lib/record/pane.ctx";
import { Focus } from "./focus";
import { createMemo, createSignal, Show } from "solid-js";
import { Unlink } from "@lucide/solid";
import { MenuQuery } from "../../lib/menu-query";
import { StreamSwitch } from "../../lib/record/stream-switch";
import { useIsMobile } from "../../lib/use-mobile";
import { ChevronsUpDownIcon } from "../icons";
import { StreamIcon } from "./stream-icon";
import { CommandItem, CommandList, CommandScroll } from "../ui/command";
import { toolbarMenuClass } from "../ui/button";
import { Picker } from "../ui/picker";

const route = getRouteApi("/$graph/");

const isApple =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform);

type SwitcherChoice = Picker.Choice & {
  readonly stream: StreamSwitch.Choice;
};

export function StreamSwitcher(props: {
  presets: readonly PresetRecordRepo.Def[];
  matched: StreamSwitch.Choice | undefined;
  onDetach?: () => void;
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
      <Picker.Trigger
        title="Switch stream (S)"
        variant="ghost"
        size="default"
        class={`${toolbarMenuClass} [&>span]:gap-2`}
      >
        <StreamIcon
          choice={props.matched}
          class="first:size-4.5 text-primary-fg-subtle @max-[29rem]/pane:hidden"
        />
        <span class="max-w-36 truncate font-semibold sm:max-w-52 @max-[42rem]/pane:max-w-28 @max-[29rem]/pane:max-w-22">
          {props.matched?.label ?? "Stream"}
        </span>
        <ChevronsUpDownIcon class="size-3.5 text-fg-subtle" />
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
            onDetach={props.onDetach ? () => close(props.onDetach) : undefined}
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
  onDetach?: () => void;
  onSelect: (choice: StreamSwitch.Choice, next: boolean) => void;
}) {
  const mobile = useIsMobile();

  const query = createMemo(() => {
    const toChoice = (group: string, groupLabel: string) => {
      return (stream: StreamSwitch.Choice): SwitcherChoice => ({
        icon: StreamSwitch.Choice.$is("preset")(stream) ? undefined : (
          <StreamIcon choice={stream} />
        ),
        value: stream.value,
        label: stream.label,
        group,
        groupLabel: () => groupLabel,
        stream,
      });
    };

    const presets = StreamSwitch.presetChoices(props.presets).map(toChoice("presets", "Presets"));
    const systemChoice = toChoice("system", "System");

    const choices: readonly SwitcherChoice[] = [
      ...presets,
      ...StreamSwitch.managementStreams.map(systemChoice),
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
          <Show when={props.onDetach || !mobile()}>
            <Picker.Footer>
              <Show when={props.onDetach}>
                {(detach) => (
                  <CommandItem value="detach-preset" onSelect={detach()}>
                    <Unlink /> Detach from preset
                  </CommandItem>
                )}
              </Show>
              <Show when={!mobile()}>
                <p class="px-2 py-1 text-xs text-fg-subtle">
                  Enter to switch · {isApple ? "⌘Enter" : "Ctrl+Enter"} to open next pane
                </p>
              </Show>
            </Picker.Footer>
          </Show>
        </CommandList>
      )}
    </Picker.Query>
  );
}

function isNextPane(event: Event): boolean {
  return (
    (event instanceof KeyboardEvent || event instanceof MouseEvent) &&
    (event.metaKey || event.ctrlKey)
  );
}
