import type { ComponentProps } from "@solidjs/web";
import { ClientBranch } from "@manotes/shared/client-branch.service";
import type { RecordSchema } from "@manotes/shared/record.schema";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import { Effect, Option, Predicate, Stream } from "effect";
import { Atom } from "effect/reactivity";
import {
  createEffect,
  Errored,
  For,
  isPending,
  Loading,
  omit,
  Show,
  type Accessor,
} from "solid-js";
import { BranchRt, GraphRt, createAtomStore } from "../../lib";
import { AtomUtils } from "../../lib/atom";
import { useAtom, useAtomResource } from "../../lib/atom-solid";
import { usePresets } from "../../lib/filters";
import { BranchPreview } from "../../lib/graph-access/branch-preview";
import { StreamSwitch } from "../../lib/record/stream-switch";
import { PaneCtx } from "../../lib/record/pane.ctx";
import { PaneNavigate } from "../../lib/record/pane.navigate";
import { BranchIcon, ChevronRightIcon } from "../icons";
import { Button } from "../ui/button";
import { toast } from "../ui/sonner";
import { StreamSwitcher } from "./stream-switcher";
import { Focus } from "./focus";
import { RecordDiff } from "./record-diff";
import { RecordLabel } from "./record-label";
import { PaneEmptyState, PaneHeader, PaneRefresh, PaneShell, RecordShell } from "./shared";

const PendingClients = GraphRt.bind((rt) => {
  return rt.atom(
    ClientBranch.Service.useSync((branches) => branches.streamPending()).pipe(Stream.unwrap),
  );
});

export function ReviewChangesButton() {
  const clients = createAtomStore(PendingClients, []);
  const openNext = PaneNavigate.useOpenNext();

  return (
    <Show when={clients.value.length > 0}>
      <Button type="button" size="xs" onClick={() => openNext(PaneSchema.make.branches({}))}>
        <BranchIcon />
        Review
      </Button>
    </Show>
  );
}

export function PaneBranches(props: ComponentProps<"section">) {
  const presets = usePresets();
  const [clients] = useAtomResource(PendingClients);
  const list = createRecordList(clients);

  return (
    <Focus.NodeProvider node={list.node}>
      <Focus.Element as={PaneShell} {...props}>
        <PaneHeader>
          <StreamSwitcher presets={presets()} matched={StreamSwitch.branches} />
        </PaneHeader>
        <Errored fallback={<PaneEmptyState>Could not load branches.</PaneEmptyState>}>
          <Loading fallback={null}>
            <div ref={list.container} class="min-h-0 flex-1 overflow-y-auto">
              <Show
                when={clients().length}
                fallback={<PaneEmptyState>No pending client changes.</PaneEmptyState>}
              >
                <For each={clients()} keyed>
                  {(clientId) => <BranchRow clientId={clientId} list={list} />}
                </For>
              </Show>
            </div>
          </Loading>
        </Errored>
      </Focus.Element>
    </Focus.NodeProvider>
  );
}

function BranchRow(props: { clientId: RecordSchema.Id; list: RecordList }) {
  const openNext = PaneNavigate.useOpenNext();
  const node = props.list.row(() => props.clientId);

  return (
    <Focus.NodeProvider node={node}>
      <Focus.Element
        as="button"
        type="button"
        class="flex w-full items-center gap-3 border-t border-border-subtle px-4 py-3 text-left text-sm hover:bg-control-hover focus:bg-control focus:border-primary-border outline-none"
        onClick={() => openNext(PaneSchema.make.branchReview({ clientId: props.clientId }))}
      >
        <BranchIcon class="size-4 shrink-0 text-fg-subtle" />
        <RecordLabel.Root id={props.clientId} />
        <ChevronRightIcon class="ml-auto size-4 shrink-0 text-fg-subtle" />
      </Focus.Element>
    </Focus.NodeProvider>
  );
}

export function PaneBranchReview(props: ComponentProps<"section"> & { clientId: RecordSchema.Id }) {
  const shell = omit(props, "clientId");
  const focus = Focus.use();
  const fid = Focus.useId();

  // Each pane owns its snapshot. Refreshing or closing it releases the SQLite fork.
  const previewFor = GraphRt.bind((rt) => {
    return Atom.family((clientId: RecordSchema.Id) => {
      return rt.atom(BranchPreview.open(clientId)).pipe(Atom.setIdleTTL(0));
    });
  });

  const [preview, controls] = useAtomResource(() => previewFor()(props.clientId), {
    suspendOnWaiting: true,
  });

  const review = () => Option.getOrUndefined(preview().review);
  const dirty = GraphRt.useStream(() => preview().dirty);
  const list = createRecordList(() => review()?.changes.map((change) => change.recordId) ?? []);

  const refresh = () => {
    controls.refetch();
    focus.request(fid.pane());
  };

  const [mutation, merge] = useAtom(
    GraphRt.bind((rt) => {
      const merge = Effect.fn("ComponentsRecordPaneBranches.merge")(function* (
        current: NonNullable<ReturnType<typeof review>>,
      ) {
        const result = yield* current
          .merge()
          .pipe(
            Effect.tapError(() => Effect.sync(() => toast.error("Could not merge this branch."))),
          );

        if (Predicate.isTagged(result, "Stale")) {
          toast.info("Main changed. Review the refreshed diff before merging.");
        }

        refresh();
      });

      return rt.fn(merge).pipe(AtomUtils.ignoreWhileWaiting);
    }),
  );

  return (
    <Focus.NodeProvider node={list.node}>
      <Focus.Element as={PaneShell} {...shell}>
        <Errored fallback={<PaneEmptyState>Could not load branch changes.</PaneEmptyState>}>
          <Loading fallback={<PaneEmptyState>Loading changes…</PaneEmptyState>}>
            <PaneHeader>
              <div class="flex min-w-0 flex-1 items-center gap-2 text-sm">
                <span class="flex min-w-0 flex-1">
                  <RecordLabel.Root id={props.clientId} />
                </span>
                <Loading fallback={null}>
                  <Show when={dirty()}>
                    <PaneRefresh
                      title="Refresh preview"
                      onRefresh={refresh}
                      disabled={mutation().waiting || isPending(preview)}
                    />
                  </Show>
                </Loading>
                <Show when={review()}>
                  {(current) => (
                    <Button
                      size="xs"
                      disabled={mutation().waiting || isPending(preview)}
                      onClick={() => merge(current())}
                    >
                      Merge
                    </Button>
                  )}
                </Show>
              </div>
            </PaneHeader>
            <div ref={list.container} class="min-h-0 flex-1 overflow-y-auto pb-8">
              <Show
                when={review()}
                keyed
                fallback={<PaneEmptyState>No pending changes.</PaneEmptyState>}
              >
                {(current) => (
                  <BranchRt.Provider value={() => current.rt}>
                    <For
                      each={current.changes}
                      fallback={
                        <PaneEmptyState>These edits leave the records unchanged.</PaneEmptyState>
                      }
                    >
                      {(change) => <ChangeCard change={change} list={list} />}
                    </For>
                  </BranchRt.Provider>
                )}
              </Show>
            </div>
          </Loading>
        </Errored>
      </Focus.Element>
    </Focus.NodeProvider>
  );
}

function ChangeCard(props: { change: ClientBranch.Change; list: RecordList }) {
  const node = props.list.row(() => props.change.recordId);

  return (
    <Focus.NodeProvider node={node}>
      <Focus.Element class="outline-none">
        <RecordShell class="py-3">
          <RecordDiff
            before={props.change.before}
            after={props.change.after}
            highlighted={node.highlightWithin()}
            variant="branch"
          />
        </RecordShell>
      </Focus.Element>
    </Focus.NodeProvider>
  );
}

type RecordList = ReturnType<typeof createRecordList>;

function createRecordList(items: Accessor<readonly RecordSchema.Id[]>) {
  const pane = PaneCtx.usePane();
  const focus = Focus.use();
  const fid = Focus.useId();
  let container: HTMLDivElement | undefined;
  let remembered: RecordSchema.Id | undefined;
  const currentId = (target: Focus.FocusId | null) => Focus.recordIn(pane().paneId, target);

  createEffect(
    () => currentId(focus.activeId()),
    (id) => {
      if (id) remembered = id;
    },
  );

  const nav = Focus.createListNavigation({
    items,
    currentId,
    toFocusId: fid.record,
    remembered: () => remembered,
  });

  const node = Focus.createNode(() => ({
    id: fid.pane(),
    // Wait for the query before resolving the request to focus the first row.
    enabled: Boolean(items()),
    focus: (element) => {
      Focus.focusBrowseTarget(element);
      nav.focusInitial();
    },
  }));

  node.registerShortcuts(nav.shortcuts);

  const row = (id: Accessor<RecordSchema.Id>) => {
    return Focus.createNode(() => ({
      id: fid.record(id()),
      focus: (element, options) => {
        Focus.focusBrowseTarget(element);

        if (options?.reveal) Focus.revealInContainer(element, container, options.reveal);
      },
    }));
  };

  return {
    node,
    row,
    container: (element: HTMLDivElement) => {
      container = element;
    },
  };
}
