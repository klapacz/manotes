import type { ComponentProps } from "@solidjs/web";
import { RecordFormat } from "@manotes/shared/record/format";
import { RecordRevisions, type RecordRevision } from "@manotes/shared/record/revisions";
import { DateTime, Stream } from "effect";
import { createEffect, createMemo, createSignal, Errored, For, Loading, Show } from "solid-js";
import { EventRepo, useGraphStream } from "../../lib";
import { PaneCtx } from "../../lib/record/pane.ctx";
import { Focus } from "./focus";
import { RecordDiff } from "./record-diff";
import { RecordLabel } from "./record-label";
import { PaneEmptyState, PaneHeader, PaneShell, RecordShell } from "./shared";

export function Root(props: ComponentProps<"section">) {
  const pane = PaneCtx.useRevisions();
  const focus = Focus.use();
  const fid = Focus.useId();

  const revisions = useGraphStream(() => {
    const id = pane().id;

    return EventRepo.Service.use((repo) => repo.streamForRecord(id)).pipe(
      Stream.unwrap,
      Stream.mapEffect((events) => RecordRevisions.reconstruct(events)),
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
  const isInitial = () => props.revision.before === null;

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
        <RecordShell data-revision-id={props.revision.id} class="py-3">
          <RecordDiff
            before={props.revision.before}
            after={props.revision.after}
            highlighted={fnode.highlightWithin()}
            header={
              <div class="flex flex-1 items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                  <span>{isInitial() ? "Created" : "Edited"}</span>
                  <time
                    datetime={DateTime.formatIso(props.revision.endedAt)}
                    class="text-fg-subtle"
                  >
                    {RecordFormat.formatUpdatedAt(props.revision.endedAt)}
                  </time>
                </div>
                <Show when={props.revision.eventCount > 1}>
                  <span class="text-xs text-fg-subtle">{props.revision.eventCount} updates</span>
                </Show>
              </div>
            }
          />
        </RecordShell>
      </Focus.Element>
    </Focus.NodeProvider>
  );
}

export * as PaneRevisions from "./pane-revisions";
