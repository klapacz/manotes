import { PaneSchema } from "@manotes/shared/record/pane.schema";
import { Link, getRouteApi } from "@tanstack/solid-router";
import { PanelLeftClose } from "@lucide/solid";
import { createMemo, For, Loading, Show } from "solid-js";
import { cx } from "../lib/cva";
import { Focus } from "./record/focus";
import { StreamIcon } from "./record/stream-icon";
import { usePresets } from "../lib/filters";
import { StreamSwitch } from "../lib/record/stream-switch";
import { AudioMemo } from "./audio-memo";
import { GraphSidebar } from "./graph-sidebar";
import { GraphMenu } from "./graph-menu";
import { DownloadStatusIndicator, SyncStatusIndicator } from "./sync-status-indicator";
import { Button } from "./ui/button";
import { WorkerHealthBanner } from "./worker-health-banner";

const navigationItem = cx(
  "flex h-8.5 min-w-0 cursor-pointer items-center gap-2.5 rounded-[0.55rem] px-2.75",
  "font-medium tracking-[-0.012em] transition-colors duration-120 hover:bg-hairline hover:text-fg",
  "data-selected:bg-primary-control-active/77 data-selected:font-semibold data-selected:text-primary-fg",
  "data-selected:[&_svg]:stroke-2 data-selected:[&_svg]:text-primary-fg-subtle",
);

const route = getRouteApi("/$graph/");

export function GraphNavbar() {
  const sidebar = GraphSidebar.use();
  const stack = route.useSearch({ shouldThrow: false, select: (search) => search.panes });
  const focus = Focus.use();

  const firstPane = () => stack()?.[0];

  const lastStream = createMemo<PaneSchema.PaneStream | undefined>((previous) => {
    return StreamSwitch.resolveLastStream({
      stack: stack(),
      focusedPaneId: focus.targetId()?.paneId,
      previousStreamId: previous?.paneId,
    });
  });

  const select = (event: MouseEvent) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }

    // When panes close, PaneScroll focuses the surviving pane.
    const panes = stack();

    if (panes?.length === 1 && lastStream()) focus.request(Focus.id(panes[0].paneId).pane());

    sidebar.onNavigate();
  };

  return (
    <aside
      class={[
        "text-[0.875rem] text-quiet",
        {
          contents: sidebar.collapsed(),
          "flex w-[clamp(15rem,18vw,17rem)] shrink-0 flex-col px-3 max-md:absolute max-md:inset-0 max-md:w-full":
            !sidebar.collapsed(),
        },
      ]}
    >
      <Show when={!sidebar.collapsed()}>
        <div class="flex h-header shrink-0 items-center justify-between gap-1">
          <GraphMenu />
          <Button
            variant="ghost"
            size="icon-sm"
            class="[&_svg]:size-4"
            title="Collapse sidebar"
            aria-label="Collapse sidebar"
            onClick={sidebar.toggle}
          >
            <PanelLeftClose />
          </Button>
        </div>
        <Navigation firstPane={firstPane()} lastStream={lastStream()} onSelect={select} />
      </Show>
      <GraphHealth />
    </aside>
  );
}

function Navigation(props: {
  firstPane: PaneSchema.Pane | undefined;
  lastStream: PaneSchema.PaneStream | undefined;
  onSelect: (event: MouseEvent) => void;
}) {
  const presets = usePresets();

  const recordingsPane = () => {
    if (props.firstPane && PaneSchema.Pane.guards.recordings(props.firstPane)) {
      return props.firstPane;
    }

    return props.lastStream;
  };

  const selected = createMemo(() => {
    const pane = props.lastStream ?? props.firstPane;

    if (!pane) return;

    if (PaneSchema.Pane.guards.branches(pane)) return StreamSwitch.branches.value;

    if (PaneSchema.Pane.guards.stream(pane)) {
      return StreamSwitch.matchStream(pane.filter, presets())?.value;
    }
  });

  const streams = createMemo(() => StreamSwitch.presetChoices(presets()));
  const tools = [...StreamSwitch.managementStreams, StreamSwitch.branches];

  const item = (choice: StreamSwitch.Choice, showIcon: boolean) => (
    <Link
      from="/$graph"
      to="/$graph"
      search={{
        panes: [
          StreamSwitch.sidebarPane({
            firstPane: props.firstPane,
            lastStream: props.lastStream,
            choice,
          }),
        ],
      }}
      viewTransition={false}
      resetScroll={false}
      data-selected={selected() === choice.value}
      class={navigationItem}
      aria-label={choice.label}
      title={choice.label}
      onClick={props.onSelect}
    >
      <Show when={showIcon}>
        <StreamIcon choice={choice} />
      </Show>
      <span class="truncate">{choice.label}</span>
    </Link>
  );

  return (
    <nav
      class="min-h-0 flex-1 overflow-y-auto pb-4 [scrollbar-width:thin] [&_svg]:size-4.25 [&_svg]:flex-none"
      aria-label="Graph"
    >
      <Loading fallback={null}>
        <div class="mt-3 grid gap-y-[0.1rem]">
          <h2 class="sr-only">Streams</h2>
          <For each={streams()}>{(choice) => item(choice, false)}</For>
          <AudioMemo.RecordingsLink
            class={navigationItem}
            paneId={recordingsPane()?.paneId}
            onNavigate={props.onSelect}
          />
        </div>
      </Loading>
      <div class="mt-6 grid gap-y-[0.1rem]">
        <h2 class="mb-1 px-2.75 text-xs leading-5.5 font-[550] text-fg-subtle">Manage</h2>
        <Loading fallback={null}>
          <For each={tools}>{(choice) => item(choice, true)}</For>
        </Loading>
      </div>
    </nav>
  );
}

function GraphHealth() {
  const sidebar = GraphSidebar.use();

  return (
    <div
      class={[
        "wrap-anywhere grid gap-1 py-2 empty:hidden",
        { "fixed bottom-4 left-4 z-20 max-w-80": sidebar.collapsed() },
      ]}
    >
      <SyncStatusIndicator />
      <DownloadStatusIndicator />
      <WorkerHealthBanner />
    </div>
  );
}
