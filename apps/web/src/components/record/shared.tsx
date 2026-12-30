import * as Model from "@manotes/model";
import { Inbox } from "@lucide/solid";
import type { ComponentProps } from "@solidjs/web";
import { BuiltinAttrs } from "@manotes/shared/builtin-attrs";
import { PaneScroll } from "../../lib/record/pane.scroll";
import { PaneNavigate } from "../../lib/record/pane.navigate";
import { Filters } from "@manotes/shared/record/filters";
import type { RecordRepo } from "@manotes/shared/record.repo";
import { getRouteApi } from "@tanstack/solid-router";
import { Data, Exit, type Types } from "effect";
import { useAtom } from "../../lib/atom-solid";
import { Atom, AsyncResult } from "effect/reactivity";
import { Show, createMemo, createSignal } from "solid-js";
import { RecordFormat } from "../../lib/record";
import { PaneCursor } from "../../lib/record/pane.cursor";
import { PaneCtx } from "../../lib/record/pane.ctx";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import {
  ArrowsOutIcon,
  ArrowUpRightIcon,
  CalendarIcon,
  EllipsisIcon,
  HistoryIcon,
  LinkIcon,
  MicIcon,
  PlusIcon,
  XIcon,
} from "../icons";
import { GraphSidebar } from "../graph-sidebar";
import { Button, toolbarButton } from "../ui/button";
import { Picker } from "../ui/picker";
import { callHandler } from "../../lib/call-handler";
import { cx } from "../../lib/cva";
import { DOMScroll } from "../../lib/dom-scroll";
import { QueryEngine } from "../../lib/query-engine";
import { MenuQuery } from "../../lib/menu-query";
import { omit, type ParentProps } from "solid-js";
import { MatchTag } from "../../lib";
import { FileRecord } from "./file-record";
import { Focus } from "./focus";
import { RecordBacklinks } from "./record-backlinks";
import { RecordProps } from "./record-props";
import { RecordPropsEntries } from "./record-props.entries";
import { LiveDoc } from "../../lib/live-doc.service";
import { LiveDocAtom } from "../../lib/live-doc.atom";

const route = getRouteApi("/$graph/");

export function PaneShell(props: ComponentProps<"section">) {
  const local = props;
  const rest = omit(props, "children", "onFocusIn");

  return (
    <section
      class={cx(
        // Appending a pane must not re-snap the old last pane to the left before we animate.
        "@container/pane h-full min-w-0 shrink-0 snap-end outline-none",
        "basis-[calc(100%/var(--pane-columns))] only:basis-full",
        "border-l border-hairline first:border-l-0",
      )}
      {...rest}
      onFocusIn={(event) => {
        callHandler(event, local.onFocusIn);

        // Entering a pane reveals it horizontally. Moves within the pane
        // must not, or they would undo an explicit scroll to another pane.
        const element = event.currentTarget;
        const from = event.relatedTarget;

        if (!(from instanceof Node && element.contains(from))) void DOMScroll.reveal(element);
      }}
    >
      <div class="flex flex-col h-full min-h-0">{local.children}</div>
    </section>
  );
}

export type RecordControls = {
  onRecord: () => void;
  isDisabled: boolean;
};

type PaneActionsProps = {
  onCreate?: () => void;
  record?: RecordControls;
};

// Pane-level controls sit on the right; children (e.g. stream filters) fill the left.
export function PaneHeader(props: ParentProps<PaneActionsProps>) {
  const ctx = PaneCtx.use();
  const scroll = PaneScroll.use();

  return (
    <div
      class={cx(
        "flex h-header shrink-0 items-center justify-between gap-4 px-5.5",
        "text-[0.9375rem] font-medium inset-shadow-[0_-1px_var(--color-hairline)]",
        "@max-[42rem]/pane:gap-2 @max-[42rem]/pane:px-3.5 @max-[29rem]/pane:px-2",
      )}
    >
      <Show when={ctx.index() === scroll.firstVisible()}>
        <GraphSidebar.ExpandButton />
      </Show>
      {props.children}
      <PaneActions onCreate={props.onCreate} record={props.record} />
    </div>
  );
}

export function PaneRefresh(props: { title: string; disabled: boolean; onRefresh: () => void }) {
  Focus.useNode().registerShortcuts([
    {
      key: [["R"]],
      enabled: () => !props.disabled,
      handler: () => {
        props.onRefresh();

        return true;
      },
    },
  ]);

  return (
    <Button
      type="button"
      variant="outline"
      size="chip"
      rounded="full"
      onClick={props.onRefresh}
      disabled={props.disabled}
      class="border-warning-border bg-warning-control text-warning-fg hover:bg-warning-control-hover focus-visible:border-warning-border focus-visible:ring-warning-border/30"
      title={props.title}
    >
      Refresh
    </Button>
  );
}

function PaneActionDivider() {
  return (
    <span
      class="mx-2 h-5 w-px bg-hairline first:ml-0 @max-[42rem]/pane:mx-0.5"
      aria-hidden="true"
    />
  );
}

function PaneActions(props: PaneActionsProps) {
  const ctx = PaneCtx.use();
  const navigate = route.useNavigate();
  const fnode = Focus.useNode();
  const hasOtherPanes = () => ctx.stack().length > 1;
  const canClose = () => hasOtherPanes() || !PaneSchema.Pane.guards.stream(ctx.pane());
  const closeOtherPanes = () => void navigate(PaneCtx.linkOptions(ctx, PaneCursor.closeOthers));
  const closePane = () => void navigate(PaneCtx.linkOptions(ctx, PaneCursor.close));

  fnode.registerShortcuts([
    {
      key: [["X"]],
      enabled: canClose,
      handler: () => {
        closePane();

        return true;
      },
    },
    {
      key: [["Shift+F"]],
      enabled: hasOtherPanes,
      handler: () => {
        closeOtherPanes();

        return true;
      },
    },
  ]);

  return (
    <div class="ml-auto flex items-center gap-1 @max-[42rem]/pane:gap-0.5 @max-[29rem]/pane:gap-0">
      <Show when={PaneSchema.Pane.guards.stream(ctx.pane())}>
        <PaneActionDivider />
      </Show>
      <Show when={props.onCreate}>
        {(onCreate) => (
          <Button
            type="button"
            {...toolbarButton}
            title="Create record (⌘/Ctrl+Enter)"
            aria-label="Create record"
            onClick={() => onCreate()()}
          >
            <PlusIcon />
          </Button>
        )}
      </Show>
      <Show when={props.onCreate && PaneSchema.Pane.guards.stream(ctx.pane())}>
        <FileRecord.UploadButton />
      </Show>
      <Show when={props.record}>
        {(record) => (
          <Button
            type="button"
            {...toolbarButton}
            title="Record audio memo"
            aria-label="Record audio memo"
            disabled={record().isDisabled}
            onClick={() => record().onRecord()}
          >
            <MicIcon />
          </Button>
        )}
      </Show>
      <Show when={props.onCreate || props.record}>
        <PaneActionDivider />
      </Show>
      <Show when={hasOtherPanes()}>
        <Button
          type="button"
          {...toolbarButton}
          title="Close other panes (Shift+F)"
          aria-label="Close other panes"
          onClick={closeOtherPanes}
        >
          <ArrowsOutIcon />
        </Button>
      </Show>
      <Button
        type="button"
        title="Close pane (X)"
        aria-label="Close pane"
        {...toolbarButton}
        disabled={!canClose()}
        onClick={closePane}
      >
        <XIcon />
      </Button>
    </div>
  );
}

export function RecordActions(props: { record: RecordRepo.Meta }) {
  const state = LiveDocAtom.use({ recordId: () => props.record.id });
  const doc = createMemo(() => LiveDoc.readyDoc(state()));

  const propGroups = createMemo(() => {
    return Atom.toStreamResult(RecordPropsEntries.byRecord()(props.record.id));
  });

  const ctx = PaneCtx.use();
  const navigate = route.useNavigate();
  const fnode = Focus.useNode();

  const openNext = PaneNavigate.useOpenNext();

  const openBacklinks = () => openNext(RecordBacklinks.pane(props.record.id));

  const openOutgoing = () => {
    return openNext(
      PaneSchema.make.stream({
        filter: [
          Model.makeFilterExpr.cmp({
            val: [["link", "<-", props.record.id], "exists", true],
          }),
          Filters.aliases.unarchived.make(),
        ],
        sort: "updated",
        view: "full",
      }),
    );
  };

  const openDate = () => {
    return openNext(
      PaneSchema.make.stream({
        filter: [
          Model.makeFilterExpr.cmp({
            val: [
              ["prop", BuiltinAttrs.dateId],
              "=",
              Model.PropValue.cases.date.make({ val: props.record.date }),
            ],
          }),
          Filters.aliases.unarchived.make(),
        ],
        sort: "date",
        view: "full",
      }),
    );
  };

  const openOnly = () => {
    const pane = ctx.pane();

    const input = PaneSchema.Pane.guards.record(pane)
      ? pane
      : PaneSchema.make.record({ id: props.record.id });

    return void navigate(PaneCtx.linkOptions(ctx, PaneCursor.replaceAll(input)));
  };

  const [menuOpen, setMenuOpen] = createSignal(false);
  const [page, setPage] = createSignal<MenuPage>(MenuPage.Actions());

  const changeMenuOpen = (open: boolean) => {
    if (open) setPage(MenuPage.Actions());

    setMenuOpen(open);
  };

  fnode.registerShortcuts([
    {
      key: [["M"]],
      handler: () => {
        changeMenuOpen(true);

        return true;
      },
    },
    {
      key: [["B", "I"]],
      handler: () => {
        openBacklinks();

        return true;
      },
    },
    {
      key: [["B", "O"]],
      handler: () => {
        openOutgoing();

        return true;
      },
    },
    {
      key: [["O"]],
      handler: () => {
        openOnly();

        return true;
      },
    },
    {
      key: [["D"]],
      handler: () => {
        openDate();

        return true;
      },
    },
  ]);

  const inStream = () => PaneSchema.Pane.guards.stream(ctx.pane());

  return (
    <div
      class={cx(
        "absolute right-2 z-2 flex gap-0.5",
        inStream() ? "top-3" : "top-4",
        "opacity-0 transition-opacity duration-120 group-hover/record:opacity-100 group-focus-within/record:opacity-100",
        "group-data-highlighted/record:opacity-100 has-data-open:opacity-100 [@media(hover:none)]:opacity-100",
      )}
    >
      <Show when={inStream()}>
        <Button
          variant="ghost"
          size="icon-xs"
          class="rounded-[0.45rem] [@media(hover:none)]:hidden"
          title="Open only this record (O)"
          aria-label="Open only this record"
          onClick={openOnly}
        >
          <ArrowsOutIcon />
        </Button>
      </Show>
      <Picker.Root label="Record actions" open={menuOpen()} onOpenChange={changeMenuOpen}>
        <Picker.Trigger
          title="Record actions (M)"
          variant="plain"
          size="icon-xs"
          class="rounded-[0.45rem] text-fg-subtle hover:bg-control-hover hover:text-fg"
        >
          <EllipsisIcon />
        </Picker.Trigger>
        <Picker.Content>
          {(close) => {
            const [propertyMutation, editProperty] = useAtom(RecordProps.Edit, {
              mode: "promiseExit",
            });

            const setProperty = async (
              action: Types.ExtractTag<RecordProps.Action, "SetProperty">,
            ) => {
              const currentDoc = doc();

              if (!currentDoc) return;

              const exit = await editProperty({
                doc: currentDoc,
                recordId: props.record.id,
                selection: action.selection,
                value: action.propVal,
              });

              if (Exit.isFailure(exit)) return;

              setPage(MenuPage.Property({ selection: action.selection }));
            };

            const actions: readonly RecordMenuChoice[] = [
              {
                ...RecordMenuAction.Navigate({ run: openOnly }),
                value: "open",
                label: "Open only this record",
                icon: <ArrowsOutIcon />,
                shortcut: "O",
              },
              {
                ...RecordMenuAction.Navigate({
                  run: () => openBacklinks(),
                }),
                value: "backlinks",
                label: "Link to",
                icon: <LinkIcon />,
                shortcut: "B I",
              },
              {
                ...RecordMenuAction.Navigate({
                  run: () => openOutgoing(),
                }),
                value: "outgoing",
                label: "Outgoing links",
                icon: <ArrowUpRightIcon />,
                shortcut: "B O",
              },
              {
                ...RecordMenuAction.Navigate({
                  run: () => openNext(PaneSchema.make.revisions({ id: props.record.id })),
                }),
                value: "revisions",
                label: "Revision history",
                icon: <HistoryIcon />,
              },
              {
                ...RecordMenuAction.Navigate({
                  run: () => openDate(),
                }),
                value: "date",
                label: "Go to date",
                icon: <CalendarIcon />,
                shortcut: "D",
                group: "date",
              },
            ];

            const query = createMemo(() => {
              return QueryEngine.combine([
                MenuQuery.choices(() => actions),
                RecordProps.query({ groups: propGroups() }),
              ]);
            });

            return (
              <MatchTag
                when={page()}
                cases={{
                  Actions: () => (
                    <>
                      <Picker.Query
                        label="Record actions"
                        query={query()}
                        onSelect={(choice) => {
                          return RecordMenuAction.$match(choice, {
                            Navigate: ({ run }) => close(run),
                            OpenProperty: ({ selection }) => {
                              if (doc()) setPage(MenuPage.Property({ selection }));
                            },
                            SetProperty: (action) => void setProperty(action),
                          });
                        }}
                      />

                      <Show when={AsyncResult.isFailure(propertyMutation())}>
                        <p role="alert" class="px-3 py-2 text-sm text-error-fg">
                          Unable to update property.
                        </p>
                      </Show>

                      <div class="border-t border-border-subtle px-3 py-2 text-xs text-fg-subtle">
                        <p>
                          Dated{" "}
                          <time datetime={props.record.date}>
                            {RecordFormat.formatShortDate(props.record.date)}
                          </time>
                        </p>
                        <p>
                          Edited <time>{RecordFormat.formatUpdatedAt(props.record.updatedAt)}</time>
                        </p>
                      </div>
                    </>
                  ),
                  Property: (page) => (
                    <Show when={doc()}>
                      {(doc) => (
                        <RecordProps.Menu
                          recordId={props.record.id}
                          doc={doc()}
                          selection={page().selection}
                          onBack={() => setPage(MenuPage.Actions())}
                          onOpenRecord={(id) => {
                            return close(() => openNext(PaneSchema.make.record({ id: id })));
                          }}
                        />
                      )}
                    </Show>
                  ),
                }}
              />
            );
          }}
        </Picker.Content>
      </Picker.Root>
    </div>
  );
}

type MenuPage = Data.TaggedEnum<{
  Actions: {};
  Property: { readonly selection: RecordPropsEntries.Selection };
}>;

const MenuPage = Data.taggedEnum<MenuPage>();

type RecordMenuAction =
  | Data.TaggedEnum<{
      Navigate: { run: () => void };
    }>
  | RecordProps.Action;

const RecordMenuAction = Data.taggedEnum<RecordMenuAction>();

type RecordMenuChoice = Picker.Choice & RecordMenuAction;

export const readingColumn =
  "reading-column group mx-auto w-[min(100%_-_3.5rem,46rem)] py-0.5 outline-none @max-[42rem]/pane:w-[calc(100%_-_1.5rem)]";

// Keep this highlight while a local control or portal temporarily takes focus.
export function RecordShell(props: ComponentProps<"article">) {
  const fnode = Focus.useNode();
  const local = props;
  const rest = omit(props, "class", "children");

  return (
    <article
      {...rest}
      class={cx(
        "group/record relative rounded-xl transition-colors duration-140 data-highlighted:bg-bg-subtle",
        local.class,
      )}
      data-highlighted={fnode.highlightWithin() ? "" : undefined}
    >
      {local.children}
    </article>
  );
}

// Group divider that heads the record below it. It sits in normal flow in the
// gutter above the card (the row wrapper, not the tinted card, is the scroll
// target), so it reads as a separator between records and autoscroll keeps it
// visible. Notes continuing a run render nothing.
export function RecordDivider(props: { date: string }) {
  return (
    <time
      datetime={props.date}
      class={cx(
        "mx-4 mt-12 mb-3 flex items-center gap-4 font-serif font-medium text-fg-subtle",
        "before:h-px before:flex-1 before:bg-hairline",
        "after:h-px after:flex-1 after:bg-hairline",
      )}
    >
      {RecordFormat.formatGroupLabel(props.date)}
    </time>
  );
}

export function PaneEmptyState(props: ParentProps) {
  return (
    <div class="my-auto grid justify-items-center gap-3 px-4 py-12 text-[0.9375rem] text-fg-subtle">
      <Inbox class="size-8 opacity-65" />
      <p>{props.children}</p>
    </div>
  );
}
