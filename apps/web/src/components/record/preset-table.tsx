import type * as Model from "@manotes/model";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import { StreamSettings } from "@manotes/shared/record/stream-settings";
import type { ComponentProps } from "@solidjs/web";
import { Effect, Option, Stream } from "effect";
import { type Accessor, createMemo, For, Loading, Show } from "solid-js";
import { BranchRt, RecordStreamCache } from "../../lib";
import { RecordLink } from "../../lib/record/link-component";
import { PaneNavigate } from "../../lib/record/pane.navigate";
import { PaneCtx } from "../../lib/record/pane.ctx";
import { StreamSwitch } from "../../lib/record/stream-switch";
import { PresetView } from "../../lib/record/preset-view";
import { RecordCreate } from "./record-create";
import { RecordLabel } from "./record-label";
import { Focus } from "./focus";
import { PaneStreamFilter } from "./pane-stream-filter";
import { PaneEmptyState, PaneShell } from "./shared";

export function useView(preset: Accessor<StreamSwitch.Stream | undefined>) {
  const pane = PaneCtx.useStream();

  // Memoize the script separately so changes to other presets do not restart the query and sandbox.
  const script = createMemo(() => {
    const current = pane();

    if (current.source) return;

    const choice = preset();

    return choice?._tag === "preset" ? choice.script : undefined;
  });

  return createMemo(() => {
    const source = script();

    if (source) return viewRows(StreamSwitch.filter(pane().filter, preset()), source);
  });
}

function viewRows(filter: Model.Filter, script: string) {
  return RecordStreamCache.Service.useSync((cache) => cache.viewRecords(filter)).pipe(
    Stream.unwrap,
    Stream.changes,
    Stream.switchMap((records) => {
      return PresetView.run(script, records).pipe(
        Effect.match({
          onSuccess: (table) => ({ table, error: undefined }),
          onFailure: (error) => ({ table: undefined, error: error.message }),
        }),
        Stream.fromEffect,
      );
    }),
  );
}

export function Root(
  props: Pick<ComponentProps<"section">, "ref"> & {
    view: ReturnType<typeof viewRows>;
    preset: StreamSwitch.Stream | undefined;
  },
) {
  const fid = Focus.useId();
  const node = Focus.createNode(() => ({ id: fid.pane(), focus: Focus.focusBrowseTarget }));
  const result = BranchRt.useStream(() => props.view);
  const pane = PaneCtx.useStream();
  const createRecord = RecordCreate.useCreateRecord();
  const openNext = PaneNavigate.useOpenNext();

  const handleCreate = () => {
    const filter = StreamSwitch.filter(pane().filter, props.preset);
    const date = Option.getOrUndefined(StreamSettings.firstDate(filter));
    createRecord({ pane: { ...pane(), filter }, date }, (record) => {
      return openNext(PaneSchema.make.record({ id: record.id }));
    });
  };

  node.registerShortcuts([
    {
      key: RecordCreate.shortcut,
      handler: () => {
        handleCreate();

        return true;
      },
    },
  ]);

  return (
    <Focus.NodeProvider node={node}>
      <Focus.Element as={PaneShell} ref={props.ref}>
        <PaneStreamFilter preset={props.preset} onCreate={handleCreate} hideDisplay />
        <Loading fallback={null}>
          <Table result={result()} />
        </Loading>
      </Focus.Element>
    </Focus.NodeProvider>
  );
}

function Table(props: { result: Stream.Success<ReturnType<typeof viewRows>> }) {
  const table = () => {
    const view = props.result.table;

    if (view?.groups.size) return view;
  };

  return (
    <Show
      when={table()}
      fallback={<PaneEmptyState>{props.result.error ?? "This stream is empty."}</PaneEmptyState>}
    >
      {(view) => (
        <div class="min-h-0 flex-1 overflow-auto px-6 pb-6 @max-[29rem]/pane:px-3">
          <table class="w-full text-left text-sm">
            <thead class="sticky top-0 bg-bg text-fg-subtle">
              <tr>
                <For each={view().columns}>
                  {(name) => <th class="py-3 pr-4 font-medium">{name}</th>}
                </For>
              </tr>
            </thead>
            <For each={Array.from(view().groups.keys())} keyed>
              {(id) => <TableGroup view={view()} id={id} />}
            </For>
          </table>
        </div>
      )}
    </Show>
  );
}

function TableGroup(props: {
  view: Effect.Success<ReturnType<typeof PresetView.run>>;
  id: Model.RecordId | null;
}) {
  const rows = () => props.view.groups.get(props.id) ?? [];

  return (
    <tbody>
      <Show when={props.view.groupBy}>
        {(column) => (
          <tr>
            <th scope="rowgroup" colspan={props.view.columns.length}>
              <div class="flex items-center gap-2 rounded-md bg-bg-subtle p-2 font-medium">
                <Show when={props.id} fallback={`No ${column()}`}>
                  {(value) => <RecordLabel.Root id={value()} />}
                </Show>
                <span class="text-xs font-normal tabular-nums text-fg-subtle">{rows().length}</span>
              </div>
            </th>
          </tr>
        )}
      </Show>
      <For each={rows()}>
        {(row) => (
          <tr class="border-t border-hairline">
            <For each={props.view.columns}>
              {(name) => (
                <td class="py-3 pr-4 align-top first:w-full first:text-fg [&:not(:first-child)]:whitespace-nowrap">
                  <Show when={row[name]}>
                    {(value) => (
                      <RecordLink id={value()} class="text-primary-fg hover:underline">
                        <RecordLabel.Root id={value()} />
                      </RecordLink>
                    )}
                  </Show>
                </td>
              )}
            </For>
          </tr>
        )}
      </For>
    </tbody>
  );
}

export * as PresetTable from "./preset-table";
