import type { ComponentProps } from "@solidjs/web";
import { RecordFormat } from "@manotes/shared/record/format";
import { RecordRevisions, type RecordRevision } from "@manotes/shared/record/revisions";
import { toLocalDateString } from "@manotes/shared/temporal/utils";
import { DateTime, Stream } from "effect";
import { createEffect, createMemo, createSignal, Errored, For, Loading, Show } from "solid-js";
import { OpLog, BranchRt } from "../../lib";
import { PaneCtx } from "../../lib/record/pane.ctx";
import { Focus } from "./focus";
import { RecordDiff } from "./record-diff";
import { RecordLabel } from "./record-label";
import { PaneEmptyState, PaneHeader, PaneShell, RecordShell } from "./shared";

export function Root(props: ComponentProps<"section">) {
  const pane = PaneCtx.useRevisions();
  const focus = Focus.use();
  const fid = Focus.useId();

  const revisions = BranchRt.useStream(() => {
    const id = pane().id;

    return OpLog.Service.useSync((log) => log.streamForRecord(id)).pipe(
      Stream.unwrap,
      Stream.mapEffect((edits) => RecordRevisions.reconstruct(edits)),
    );
  });

  const revisionIds = createMemo(() => (revisions() ?? []).map((revision) => revision.id));
  const [lastFocused, setLastFocused] = createSignal<string>();
  let scrollElement: HTMLDivElement | undefined;

  createEffect(
    () => Focus.revisionIn(pane().paneId, focus.activeId()),
    (id) => {
      if (id !== undefined) setLastFocused(id);
    },
  );

  const nav = Focus.createListNavigation({
    items: revisionIds,
    currentId: (target) => Focus.revisionIn(pane().paneId, target),
    toFocusId: fid.revision,
    remembered: lastFocused,
  });

  const fnode = Focus.createNode(() => ({
    id: fid.pane(),
    focus: (element) => {
      Focus.focusBrowseTarget(element);
      nav.focusInitial();
    },
  }));

  fnode.registerShortcuts(nav.shortcuts);

  return (
    <Focus.NodeProvider node={fnode}>
      <Focus.Element as={PaneShell} {...props}>
        <PaneHeader>
          <div class="flex min-w-0 items-center gap-2 text-sm">
            <span class="shrink-0 font-medium text-fg">Revisions</span>
            <span class="min-w-0 truncate text-fg-subtle">
              <RecordLabel.Root id={pane().id} />
            </span>
          </div>
        </PaneHeader>
        <Errored fallback={<PaneEmptyState>Failed to load revisions.</PaneEmptyState>}>
          <Loading fallback={null}>
            <div
              ref={(element) => {
                scrollElement = element;
              }}
              class="min-h-0 flex-1 overflow-y-auto pb-8"
            >
              <Show
                when={(revisions()?.length ?? 0) > 0}
                fallback={<PaneEmptyState>No revisions yet.</PaneEmptyState>}
              >
                <div class="flex flex-col">
                  <For each={revisions()} keyed={(revision) => revision.id}>
                    {(revision) => (
                      <RevisionCard revision={revision()} scrollContainer={() => scrollElement} />
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </Loading>
        </Errored>
      </Focus.Element>
    </Focus.NodeProvider>
  );
}

function RevisionCard(props: {
  revision: RecordRevision;
  scrollContainer: () => HTMLDivElement | undefined;
}) {
  const fid = Focus.useId();

  const fnode = Focus.createNode(() => ({
    id: fid.revision(props.revision.id),
    focus: (element, options) => {
      Focus.focusBrowseTarget(element);

      if (options?.reveal) {
        Focus.revealInContainer(element, props.scrollContainer(), options.reveal);
      }
    },
  }));

  return (
    <Focus.NodeProvider node={fnode}>
      <Focus.Element class="outline-none group">
        <RecordShell data-revision-id={props.revision.id} class="border-t-0 py-3">
          <RevisionDivider revision={props.revision} />
          <RecordDiff
            before={props.revision.before}
            after={props.revision.after}
            highlighted={fnode.highlightWithin()}
          />
        </RecordShell>
      </Focus.Element>
    </Focus.NodeProvider>
  );
}

function RevisionDivider(props: { revision: RecordRevision }) {
  const end = () => props.revision.endedAt;

  return (
    <div class="flex items-center gap-3 pb-2 text-sm text-fg-subtle">
      <span class="h-px flex-1 bg-border-subtle" />
      <time
        datetime={DateTime.formatIso(end())}
        title={RecordFormat.formatUpdatedAt(end())}
        class="text-center"
      >
        {RecordFormat.formatGroupLabel(toLocalDateString(end()))}
        <span class="ml-2 tabular-nums">{DateTime.formatLocal(end(), { timeStyle: "short" })}</span>
      </time>
      <Show when={props.revision.editCount > 1}>
        <span aria-hidden="true">·</span>
        <span class="shrink-0">{props.revision.editCount} updates</span>
      </Show>
      <span class="h-px flex-1 bg-border-subtle" />
    </div>
  );
}

export * as PaneRevisions from "./pane-revisions";
