import type * as Model from "@manotes/model";
import { StreamSettings } from "@manotes/shared/record/stream-settings";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import { NestedStreamFilterEditor } from "./nested-stream-filter";
import type { FilterMenu } from "./filter-picker";
import { StreamDisplay } from "./stream-display";
import { StreamSwitcher } from "./stream-switcher";
import { getRouteApi } from "@tanstack/solid-router";
import { Loading, Show, createSignal, isPending } from "solid-js";
import { usePresets } from "../../lib/filters";
import { PaneCursor } from "../../lib/record/pane.cursor";
import { PaneCtx } from "../../lib/record/pane.ctx";
import { StreamSwitch } from "../../lib/record/stream-switch";
import { MatchTag } from "../../lib";
import { HorizontalScroll } from "../ui/horizontal-scroll";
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

  const changeFilter = (filter: Model.Filter) => {
    void navigate({
      ...PaneCtx.linkOptions(
        ctx,
        PaneCursor.updateCurrent(() => ({ ...pane(), filter })),
      ),
      replace: false,
    });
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
        setMenu({ open: true, body: true });

        return true;
      },
    },
  ]);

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
                {trigger}
                <Show when={!props.hideDisplay}>
                  <StreamDisplay.Menu settings={pane()} onChange={changeDisplay} />
                </Show>
              </div>
            </HorizontalScroll>
          </PaneHeader>
          {filters}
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
