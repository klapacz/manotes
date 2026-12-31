import { PaneSchema } from "@manotes/shared/record/pane.schema";
import type * as Model from "@manotes/model";
import type { ComponentProps } from "@solidjs/web";
import { StreamSettings } from "@manotes/shared/record/stream-settings";
import { Effect, Equal, Fiber, Option, Stream } from "effect";
import {
  Loading,
  Reveal,
  Show,
  createEffect,
  createMemo,
  createProjection,
  createSignal,
  isPending,
} from "solid-js";
import { VirtualList } from "../../lib/virtual-list";
import { RecordStreamCache, BranchRt } from "../../lib";
import { StreamSwitch } from "../../lib/record/stream-switch";
import { usePresets } from "../../lib/filters";
import { PaneCtx } from "../../lib/record/pane.ctx";
import { RecordStream } from "../../lib/record/stream";
import { EditorPool } from "./editor-pool";
import { RecordCreate } from "./record-create";
import { PaneStreamFilter } from "./pane-stream-filter";
import { Focus } from "./focus";
import { PresetTable } from "./preset-table";
import { PaneStreamRow } from "./pane-stream-row";
import { PaneStreamRecording } from "./pane-stream-recording";
import { PaneEmptyState, PaneShell } from "./shared";

const PRELOAD_EDITOR_COUNT = 12;

const MIN_SWITCH_HOLD = "150 millis";

export function PaneStream(props: ComponentProps<"section">) {
  const pane = PaneCtx.useStream();
  const presets = usePresets();

  const preset = createMemo(() => StreamSwitch.choiceFor(pane().stream, presets()), {
    equals: Equal.equals,
  });

  const view = PresetTable.useView(preset);

  return (
    <Show
      when={PaneSchema.Stream.guards.stream(pane().stream) || preset()}
      fallback={
        <PaneShell ref={props.ref}>
          <PaneEmptyState>Preset unavailable.</PaneEmptyState>
        </PaneShell>
      }
    >
      <Show when={view()} fallback={<EditorStream section={props} preset={preset()} />}>
        {(view) => <PresetTable.Root ref={props.ref} view={view()} preset={preset()} />}
      </Show>
    </Show>
  );
}

function EditorStream(props: {
  section: ComponentProps<"section">;
  preset: StreamSwitch.Stream | undefined;
}) {
  const pane = PaneCtx.useStream();

  const filter = createMemo(() => StreamSwitch.filter(pane().filter, props.preset), {
    equals: Equal.equals,
  });

  const focus = Focus.use();
  const fid = Focus.useId();
  const [refreshToken, setRefreshToken] = createSignal(0);

  // Display-only pane changes (the snippet view) must not restart the query.
  const query = createMemo(() => ({ filter: filter(), sort: pane().sort }), {
    equals: Equal.equals,
  });

  // Pooled editors persist across row unmounts and query transitions.
  const pool = EditorPool.create(filter);

  const recording = PaneStreamRecording.use(filter);

  let committedQuery: ReturnType<typeof query> | undefined;

  // The DB query owns filtering and sorting; the stream only layers the
  // refresh-gated pinned snapshot on top of the matching rows. Each resolved
  // emission has already preloaded and booted the first editor slots.
  const stream = BranchRt.useStream(
    () => {
      const currentQuery = query();
      refreshToken();

      const isSwitch = committedQuery !== undefined && !Equal.equals(committedQuery, currentQuery);

      return Stream.unwrap(
        Effect.gen(function* () {
          // Run the minimum switch hold concurrently with SQL + editor preload
          // so fast switches let the pending dim and closing picker settle cleanly.
          const hold = isSwitch
            ? yield* Effect.forkScoped(Effect.sleep(MIN_SWITCH_HOLD))
            : undefined;

          const awaitHold = hold ? Fiber.join(hold) : Effect.void;

          const changes = yield* RecordStreamCache.Service.use((cache) => {
            return cache.changes(currentQuery);
          });

          return changes.pipe(
            Stream.scan(() => RecordStream.initialState, RecordStream.retain(currentQuery.sort)),
            // `scan` emits its initial accumulator before the first SQL result;
            // keep resolved state tied to real rows, after the first result is preloaded.
            Stream.drop(1),
            Stream.mapEffect((state) => {
              return Effect.all(
                [Effect.scoped(pool.preload(preloadRecordIds(state.items))), awaitHold],
                { concurrency: "unbounded" },
              ).pipe(
                Effect.tap(() => Effect.sync(() => (committedQuery = currentQuery))),
                Effect.as({ ...state, sort: currentQuery.sort }),
              );
            }),
          );
        }),
      );
    },
    { deferred: true },
  );

  // Draft changes rebuild the final list without restarting SQL or entering its
  // pinned snapshot. Keep a plain array memo for non-UI derivations (`listOrder`)
  // and reconcile by ListItem.id into a projection so virtua reuses mounted editors.
  const list = createMemo(() => {
    const current = stream();

    return RecordStream.list({
      items: current.items,
      draft: recording.draft(),
      sort: current.sort,
    });
  });

  const rows = createProjection<ReadonlyArray<RecordStream.ListItem>>(list, [], { key: "id" });

  const refresh = () => setRefreshToken((token) => token + 1);

  const createRecord = RecordCreate.useCreateRecord();

  const createRecordOn = (date: string | undefined) => {
    createRecord({ date, pool, pane: { ...pane(), filter: filter() } }, (record) => {
      refresh();
      focus.request(fid.editor(record.id), { reveal: "always" });
    });
  };

  const filteredDate = () => {
    return Option.getOrUndefined(StreamSettings.firstDate(filter()));
  };

  const hasSearch = () => {
    return StreamSettings.firstSearch(filter()).pipe(
      Option.exists((text) => text.trim().length > 0),
    );
  };

  const handleCreate = () => createRecordOn(filteredDate());

  // From a record, create beside it on its date; otherwise use the pane's date.
  const createNearFocus = () => {
    const recordId = Focus.recordIn(pane().paneId, focus.activeId());
    const row = list().find((row) => RecordStream.recordId(row) === recordId);

    createRecordOn(row ? RecordStream.date(row) : filteredDate());
  };

  // Rendering, keyboard order and retention all derive from these same rows.
  const listOrder = createMemo(() => recordIdsFromRows(list()));

  const [lastFocused, setLastFocused] = createSignal<Model.RecordId>();

  const record = recording.createControls({
    // Recording is available everywhere for now.
    // TODO: Consider restricting it to streams filtered by `_tag = "note"`.
    enabled: () => true,
    getFocusedRow() {
      // The Record button may have taken focus from the originating record.
      const id = Focus.recordIn(pane().paneId, focus.activeId()) ?? lastFocused();

      if (!id) return undefined;

      return stream().items.find(({ record }) => record.id === id);
    },
  });

  const pendingRecord = () => Focus.recordIn(pane().paneId, focus.pendingId());

  const retained = () => {
    return [lastFocused(), pendingRecord(), recording.draftId()].filter((id) => id !== undefined);
  };

  const nav = Focus.createListNavigation({
    items: listOrder,
    currentId: (target) => Focus.recordIn(pane().paneId, target),
    toFocusId: fid.record,
    remembered: lastFocused,
  });

  const fnode = Focus.createNode(() => ({
    id: fid.pane(),
    // Stay unregistered while a deferred query is pending so pending pane focus
    // requests wait for the new rows instead of landing on stale items.
    enabled: Boolean(stream()) && !isPending(() => stream()),
    focus: (element) => {
      Focus.focusBrowseTarget(element);
      // A remembered record still in view keeps its reading position.
      nav.focusInitial();
    },
  }));

  fnode.registerShortcuts([
    ...nav.shortcuts,
    {
      key: RecordCreate.shortcut,
      handler: () => {
        createNearFocus();

        return true;
      },
    },
  ]);

  createEffect(
    () => ({ id: focus.activeId(), paneId: pane().paneId }),
    ({ id, paneId }) => {
      const recordId = Focus.recordIn(paneId, id);

      if (recordId) setLastFocused(recordId);
    },
  );

  return (
    <Focus.NodeProvider node={fnode}>
      <Focus.Element as={PaneShell} {...props.section}>
        <Reveal order="sequential">
          <Loading fallback={null}>
            <PaneStreamFilter
              preset={props.preset}
              onCreate={handleCreate}
              record={record()}
              dirty={stream().dirty}
              onRefresh={refresh}
            />
          </Loading>
          <Loading fallback={null}>
            <EditorPool.Provider pool={pool}>
              <div
                class={[
                  "flex min-h-0 flex-1 flex-col transition-opacity duration-150 ease-out",
                  { "opacity-45": isPending(() => stream()) },
                ]}
              >
                <Show
                  when={rows.length > 0}
                  fallback={
                    <PaneEmptyState>
                      {hasSearch() ? "No records match your search." : "This stream is empty."}
                    </PaneEmptyState>
                  }
                >
                  <VirtualList.Root data={rows} key={RecordStream.recordId} retained={retained()}>
                    {(item) => (
                      <PaneStreamRow.Root row={item} onClearDraft={recording.clearDraft} />
                    )}
                  </VirtualList.Root>
                </Show>
              </div>
            </EditorPool.Provider>
          </Loading>
        </Reveal>
      </Focus.Element>
    </Focus.NodeProvider>
  );
}

function preloadRecordIds(items: RecordStream.InnerItems): ReadonlyArray<Model.RecordId> {
  return items.slice(0, PRELOAD_EDITOR_COUNT).map(({ record }) => record.id);
}

function recordIdsFromRows(
  rows: ReadonlyArray<RecordStream.ListItem>,
): ReadonlyArray<Model.RecordId> {
  return rows.map(RecordStream.recordId);
}
