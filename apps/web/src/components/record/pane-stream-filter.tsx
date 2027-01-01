import type * as Model from "@manotes/model";
import { StreamSettings } from "@manotes/shared/record/stream-settings";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import { NestedStreamFilterEditor } from "./nested-stream-filter";
import type { FilterMenu } from "./filter-picker";
import { StreamDisplay } from "./stream-display";
import { StreamSwitcher } from "./stream-switcher";
import { getRouteApi } from "@tanstack/solid-router";
import { Loading, Show, createMemo, createSignal, isPending } from "solid-js";
import { useIsMobile } from "../../lib/use-mobile";
import { usePresets } from "../../lib/filters";
import { PaneCursor } from "../../lib/record/pane.cursor";
import { PaneCtx } from "../../lib/record/pane.ctx";
import { StreamSwitch } from "../../lib/record/stream-switch";
import { MatchTag } from "../../lib";
import { Button, toolbarButton } from "../ui/button";
import { HorizontalScroll } from "../ui/horizontal-scroll";
import { SearchIcon, XIcon } from "../icons";
import { FilterActions } from "./filter-actions";
import { Focus } from "./focus";
import { ReviewChangesButton } from "./pane-branches";
import { PaneHeader, PaneRefresh, type RecordControls } from "./shared";
import { PropScope } from "./prop-scope";
import { RuleTargets } from "./rule-targets";
import { ClientAccess } from "./client-access";
import { PresetFilter } from "./preset-filter";

const route = getRouteApi("/$graph/");

export function PaneStreamFilter(props: {
  preset: StreamSwitch.Stream | undefined;
  dirty?: boolean;
  onRefresh?: () => void;
  onCreate: () => void;
  hideDisplay?: boolean;
  record?: RecordControls;
}) {
  const ctx = PaneCtx.use();
  const pane = PaneCtx.useStream();
  const navigate = route.useNavigate();
  const presets = usePresets();

  const focus = Focus.use();
  const fid = Focus.useId();
  const [menu, setMenu] = createSignal<FilterMenu>({ open: false });

  const source = () => {
    const current = pane();

    if (PaneSchema.Pane.guards.stream(current)) return current.source;
  };

  const targetOnly = () => {
    const current = source();

    return current !== undefined && !PaneSchema.Source.guards.preset(current);
  };

  const detach = () => {
    void navigate(
      PaneCtx.linkOptions(
        ctx,
        PaneCursor.updateCurrent(() => {
          return PaneSchema.make.stream({
            paneId: pane().paneId,
            sort: pane().sort,
            view: pane().view,
            filter: StreamSwitch.filter(pane().filter, props.preset),
          });
        }),
      ),
    );
  };

  const mobile = useIsMobile();
  let searchInput: HTMLInputElement | undefined;
  const search = createMemo(() => FilterActions.bodySearch(pane().filter));

  const searchOpen = () => search().text !== undefined;

  const changeFilter = (filter: Model.Filter, replace = false) => {
    return navigate({
      ...PaneCtx.linkOptions(
        ctx,
        PaneCursor.updateCurrent(() => ({ ...pane(), filter })),
      ),
      replace,
    });
  };

  const openSearch = async () => {
    if (!searchOpen()) await changeFilter(search().change(""), true);
    searchInput?.select();
  };

  const changeDisplay = (display: StreamSettings.Display) => {
    void navigate({
      ...PaneCtx.linkOptions(
        ctx,
        PaneCursor.updateCurrent(() => ({ ...pane(), ...display })),
      ),
      replace: false,
    });
  };

  Focus.useNode().registerShortcuts([
    {
      key: [["F"]],
      handler: () => {
        setMenu({ open: true });

        return true;
      },
    },
    {
      key: [["/"]],
      handler: () => {
        if (source()) setMenu({ open: true, body: true });
        else void openSearch();

        return true;
      },
    },
  ]);

  const SearchField = () => {
    const clear = () => {
      if (search().text) void changeFilter(search().change(undefined), true);
      focus.request(fid.pane());
    };

    return (
      <div class="flex h-8 items-center gap-2 rounded-lg border border-border px-2 text-sm font-normal text-fg-subtle focus-within:border-primary-border focus-within:ring-2 focus-within:ring-primary-border/20">
        <SearchIcon class="size-4 shrink-0" />
        <input
          ref={(element) => (searchInput = element)}
          aria-label="Search stream"
          placeholder="Search"
          value={search().text}
          class="min-w-0 flex-1 text-fg outline-none placeholder:text-fg-subtle"
          onInput={(event) => {
            if (!event.currentTarget.value) return clear();

            void changeFilter(search().change(event.currentTarget.value), true);
          }}
          onBlur={(event) => {
            if (!event.currentTarget.value && search().text === "") {
              void changeFilter(search().change(undefined), true);
            }
          }}
          onKeyDown={(event) => {
            if (event.isComposing) return;

            if (event.key !== "Escape" && event.key !== "Enter") return;

            event.preventDefault();

            if (event.key === "Escape") clear();
            else focus.request(fid.pane());
          }}
        />
        <Show
          when={search().text}
          fallback={
            <kbd class="hidden rounded border border-hairline px-1 text-xs md:block">/</kbd>
          }
        >
          <button
            type="button"
            aria-label="Clear search"
            class="rounded p-0.5 hover:bg-control-hover hover:text-fg"
            onClick={clear}
          >
            <XIcon class="size-3.5" />
          </button>
        </Show>
      </div>
    );
  };

  return (
    <NestedStreamFilterEditor
      filter={pane().filter}
      targetOnly={targetOnly()}
      onChange={changeFilter}
      menu={menu()}
      onMenuChange={setMenu}
      onClose={() => focus.request(fid.pane())}
      onOpenRecord={(id) => {
        void navigate(
          PaneCtx.linkOptions(ctx, PaneCursor.replaceAll(PaneSchema.make.record({ id }))),
        );
      }}
    >
      {(trigger, filters) => (
        <>
          <PaneHeader onCreate={props.onCreate} record={props.record}>
            <HorizontalScroll class="-mx-4 flex-1 [scrollbar-width:none]" contentClass="gap-1 py-1">
              <Show when={!targetOnly()}>
                <StreamSwitcher
                  presets={presets()}
                  matched={props.preset}
                  onDetach={props.preset ? detach : undefined}
                />
              </Show>
              <Loading fallback={null}>
                <Show when={props.dirty && props.onRefresh}>
                  {(refresh) => (
                    <PaneRefresh
                      title="Refresh records that moved or no longer match the filters"
                      onRefresh={refresh()}
                      disabled={isPending(() => props.dirty)}
                    />
                  )}
                </Show>
              </Loading>
              <ReviewChangesButton />
              <div class="ml-auto flex items-center gap-1 pl-1">
                <Show when={!source() && !searchOpen()}>
                  <Button
                    type="button"
                    {...toolbarButton}
                    title="Search stream (/)"
                    aria-label="Search stream"
                    onClick={openSearch}
                  >
                    <SearchIcon />
                  </Button>
                </Show>
                <Show when={!mobile() && !source() && searchOpen()}>
                  <div class="mr-1 w-48 @max-[42rem]/pane:w-32">
                    <SearchField />
                  </div>
                </Show>
                {trigger}
                <Show when={!props.hideDisplay}>
                  <StreamDisplay.Menu settings={pane()} onChange={changeDisplay} />
                </Show>
              </div>
            </HorizontalScroll>
          </PaneHeader>
          <Show when={mobile() && !source() && searchOpen()}>
            <div class="border-b border-hairline px-3 py-2">
              <SearchField />
            </div>
          </Show>
          <Show when={source() || !searchOpen() || pane().filter.length > 1}>{filters}</Show>
          <Show when={source()}>
            {(source) => (
              <MatchTag
                when={source()}
                cases={{
                  prop: (source) => (
                    <PropScope.Header
                      propId={source().id}
                      filter={pane().filter}
                      onDiscard={changeFilter}
                    />
                  ),
                  rule: (source) => (
                    <RuleTargets.Header
                      ruleId={source().id}
                      filter={pane().filter}
                      onDiscard={changeFilter}
                    />
                  ),
                  client: (source) => (
                    <ClientAccess.Header
                      clientId={source().id}
                      filter={pane().filter}
                      onDiscard={changeFilter}
                    />
                  ),
                  preset: (source) => (
                    <PresetFilter.Header
                      presetId={source().id}
                      filter={pane().filter}
                      onDiscard={changeFilter}
                    />
                  ),
                }}
              />
            )}
          </Show>
        </>
      )}
    </NestedStreamFilterEditor>
  );
}
