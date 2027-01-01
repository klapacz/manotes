import * as Model from "@manotes/model";
import { Effect, Exit, flow, Stream, Array, Struct, Match } from "effect";
import { useEditor } from "@manotes/prosekit-solid";
import {
  AutocompleteEmpty,
  AutocompleteItem,
  AutocompletePopup,
  AutocompletePositioner,
  AutocompleteRoot,
} from "@manotes/prosekit-solid/autocomplete";
import { Errored, For, Loading, Show, createMemo, createSignal } from "solid-js";
import {
  commandEmptyClass,
  commandItemBaseClass,
  commandListClass,
  commandSurfaceClass,
} from "../../../components/ui/command";
import { RecordCreate } from "../../../components/record/record-create";
import {
  RecordRepo,
  GraphRt,
  BranchRt,
  createAtomState,
  createAtomStore,
  createSyncedAtom,
} from "../..";
import { cx } from "../../cva";
import { useArrowKeyAliases } from "../autocomplete";
import { RecordFormat } from "../../record";
import type { AppExtension } from "../../../editor.extension";
import { BrowserExtensionClient } from "../../browser-extension/client";
import { BrowserExtensionTabRecordService } from "../../browser-extension/tab-record/service";
import { BrowserExtension } from "@manotes/shared/browser-extension/contract";
import { useAtom } from "../../atom-solid";
import { usePresets } from "../../filters";
import { StreamSwitch } from "../../record/stream-switch";
import { PaneCtx } from "../../record/pane.ctx";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import { createRecordLabel, createStreamRefLabel } from "../stream-ref/extension";
import type { StreamRefSpec } from "@manotes/shared/editor/stream-ref/spec";

const BACKLINK_REGEX = /\[\[([^\]\n]*)$/u;

const TAB_REGEX = /\[@([^\]\n]*)$/u;

const STREAM_REF_REGEX = /\[!([^\]\n]*)$/u;

type BacklinkRecord = {
  id: Model.RecordId;
  title: string;
  _tag: Model.RecordTag;
};

const EMPTY_BACKLINK_RECORDS: BacklinkRecord[] = [];

const EMPTY_TAB_CANDIDATES: BrowserExtension.TabCandidate[] = [];

const popupClass = cx(commandSurfaceClass, commandListClass, "block w-56 border p-1 shadow-md");

const CreateTabRecord = GraphRt.bind((rt) => {
  return rt.fn(
    Effect.fn("LibEditorBacklinkMenu.createTabRecord")(function* (
      tab: BrowserExtension.TabCandidate,
    ) {
      const service = yield* BrowserExtensionTabRecordService.Service;

      return yield* service.createFromTab(tab);
    }),
  );
});

export default function BacklinkMenu(props: { currentRecordId: Model.RecordId }) {
  const editor = useEditor<AppExtension>();
  const onSelect = createBacklinkInsertion(editor);

  const [query, setRawQuery, rawQueryAtom] = createAtomState("");
  const currentRecordIdAtom = createSyncedAtom(() => props.currentRecordId);
  const [isOpen, setOpen, openAtom] = createAtomState(false);
  useArrowKeyAliases(editor, isOpen);

  const createRecord = RecordCreate.useCreateRecord();

  const onCreatePage = (title: string) => {
    return createRecord({ payload: RecordCreate.pagePayload(title) }, (record) => {
      return onSelect(record.id);
    });
  };

  const records = createAtomStore(
    BranchRt.bind((rt) => {
      return rt.atom((get) => {
        const query = get(rawQueryAtom);
        const currentRecordId = get(currentRecordIdAtom);

        if (!get(openAtom)) return Stream.succeed(EMPTY_BACKLINK_RECORDS);

        return RecordRepo.Service.useSync((repo) => {
          return repo.searchPreview([
            Model.makeFilterExpr.cmp({ val: ["body", "contains", query.trim()] }),
          ]).stream;
        }).pipe(
          Stream.unwrap,
          Stream.map(
            flow(
              Array.filter((record) => record.id !== currentRecordId),
              Array.map((record) => ({
                ...record,
                title: RecordFormat.label(record),
              })),
              Array.map(Struct.pick(["id", "title", "_tag"])),
            ),
          ),
        );
      });
    }),
    EMPTY_BACKLINK_RECORDS,
  );

  return (
    <AutocompleteRoot
      regex={BACKLINK_REGEX}
      filter={() => true}
      queryBuilder={rawQuery}
      onOpenChange={(event) => setOpen(event.detail)}
      onQueryChange={(event) => setRawQuery(event.detail)}
    >
      <AutocompletePositioner class="z-50 block">
        <AutocompletePopup class={popupClass}>
          <AutocompleteEmpty class={commandEmptyClass}>No matching records</AutocompleteEmpty>

          <For each={records.value}>
            {(record) => (
              <AutocompleteItem
                class={cx(
                  commandItemBaseClass,
                  "data-highlighted:bg-control-hover data-highlighted:text-fg",
                )}
                onSelect={() => onSelect(record.id)}
                value={record.id}
              >
                <span class="min-w-0 flex-1 truncate">{record.title}</span>
                <Show when={RecordFormat.kindLabel(record._tag)}>
                  {(label) => <span class="shrink-0 text-sm text-fg-subtle">{label()}</span>}
                </Show>
              </AutocompleteItem>
            )}
          </For>

          {/* Keyed so the item is recreated on each query change: the prosekit
            solid wrapper renders children via solid-js/h and does not track
            dynamic text children reactively after first render. */}
          <Show when={query().trim()} keyed>
            {(title) => (
              <AutocompleteItem
                class={cx(
                  commandItemBaseClass,
                  "data-highlighted:bg-control-hover data-highlighted:text-fg",
                )}
                onSelect={() => onCreatePage(title)}
                value={`create:${title}`}
              >
                Create page “{title}”
              </AutocompleteItem>
            )}
          </Show>
        </AutocompletePopup>
      </AutocompletePositioner>
    </AutocompleteRoot>
  );
}

export function TabMenu() {
  const editor = useEditor<AppExtension>();
  const onSelect = createBacklinkInsertion(editor);

  const [, setRawQuery, rawQueryAtom] = createAtomState("");
  const [isOpen, setOpen, openAtom] = createAtomState(false);
  useArrowKeyAliases(editor, isOpen);

  const tabs = createAtomStore(
    GraphRt.bind((rt) => {
      return rt.atom((get) => {
        const query = get(rawQueryAtom);

        if (!get(openAtom)) return Stream.succeed(EMPTY_TAB_CANDIDATES);

        return BrowserExtensionClient.watchTabs.pipe(Stream.map(filterTabs(query)));
      });
    }),
    EMPTY_TAB_CANDIDATES,
  );

  const [, createTabRecord] = useAtom(CreateTabRecord, { mode: "promiseExit" });

  const onTabSelect = async (tab: BrowserExtension.TabCandidate) => {
    const exit = await createTabRecord(tab);

    if (Exit.isFailure(exit)) return;

    onSelect(exit.value.id);
  };

  return (
    <AutocompleteRoot
      regex={TAB_REGEX}
      filter={() => true}
      queryBuilder={rawQuery}
      onOpenChange={(event) => setOpen(event.detail)}
      onQueryChange={(event) => setRawQuery(event.detail)}
    >
      <AutocompletePositioner class="z-50 block">
        <AutocompletePopup class={popupClass}>
          <AutocompleteEmpty class={commandEmptyClass}>No matching tabs</AutocompleteEmpty>

          <For each={tabs.value}>
            {(tab) => (
              <AutocompleteItem
                class={cx(
                  commandItemBaseClass,
                  "data-highlighted:bg-control-hover data-highlighted:text-fg",
                )}
                onSelect={() => onTabSelect(tab)}
                value={tab.id.toString()}
              >
                <div class="min-w-0">
                  <div class="truncate">{tab.title}</div>
                  <div class="truncate text-xs text-fg-subtle">{tab.url}</div>
                </div>
              </AutocompleteItem>
            )}
          </For>
        </AutocompletePopup>
      </AutocompletePositioner>
    </AutocompleteRoot>
  );
}

export function StreamRefMenu() {
  const editor = useEditor<AppExtension>();
  const insertBacklink = createBacklinkInsertion(editor);
  const ctx = PaneCtx.use();
  const [query, setQuery] = createSignal("");
  const [isOpen, setOpen] = createSignal(false);
  useArrowKeyAliases(editor, isOpen);

  const presets = usePresets();

  const panes = createMemo(() => {
    if (!isOpen()) return [];

    return ctx.stack().flatMap<PaneSchema.PaneRecord | PaneSchema.PaneStream>((pane) => {
      return Match.value(pane).pipe(
        Match.tag("record", "stream", (current) => [current]),
        Match.tag("preset", "system", (current) => {
          const preset = StreamSwitch.choiceFor(current, presets());

          if (!preset) return [];

          return [{ ...current, filter: StreamSwitch.filter(current.filter, preset) }];
        }),
        Match.orElse(() => []),
      );
    });
  });

  const onSelect = (pane: PaneSchema.PaneRecord | PaneSchema.PaneStream) => {
    if (PaneSchema.Pane.guards.record(pane)) {
      insertBacklink(pane.id);

      return;
    }

    // Capture the settings now; later edits to the source pane do not change the ref.
    const attrs: StreamRefSpec.Attrs = {
      filter: pane.filter,
      sort: pane.sort,
      view: pane.view,
    };

    queueMicrotask(() => {
      editor().view.focus();
      editor().commands.insertStreamRef(attrs);
      editor().commands.insertText({ text: " " });
    });
  };

  return (
    <AutocompleteRoot
      regex={STREAM_REF_REGEX}
      filter={() => true}
      queryBuilder={rawQuery}
      onOpenChange={(event) => setOpen(event.detail)}
      onQueryChange={(event) => setQuery(event.detail)}
    >
      <AutocompletePositioner class="z-50 block">
        <AutocompletePopup class={cx(popupClass, "w-80")}>
          <AutocompleteEmpty class={commandEmptyClass}>No matching open panes</AutocompleteEmpty>
          <For each={panes()}>
            {(pane) => (
              <Errored fallback={null}>
                <Loading fallback={null}>
                  <StreamRefMenuItem pane={pane} query={query()} onSelect={() => onSelect(pane)} />
                </Loading>
              </Errored>
            )}
          </For>
        </AutocompletePopup>
      </AutocompletePositioner>
    </AutocompleteRoot>
  );
}

function StreamRefMenuItem(props: {
  pane: PaneSchema.PaneRecord | PaneSchema.PaneStream;
  query: string;
  onSelect: () => void;
}) {
  const pane = props.pane;

  const resolveLabel = PaneSchema.Pane.guards.record(pane)
    ? createRecordLabel(() => pane.id)
    : createStreamRefLabel(() => pane);

  const label = () => resolveLabel() ?? "[unavailable record]";

  return (
    <Show when={label().toLowerCase().includes(props.query.toLowerCase()) && label()} keyed>
      {(title) => (
        <AutocompleteItem
          class={cx(
            commandItemBaseClass,
            "data-highlighted:bg-control-hover data-highlighted:text-fg",
          )}
          onSelect={props.onSelect}
          value={props.pane.paneId}
        >
          {title}
        </AutocompleteItem>
      )}
    </Show>
  );
}

type AppEditor = ReturnType<typeof useEditor<AppExtension>>;

function createBacklinkInsertion(editor: AppEditor) {
  const insertBacklink = (id: Model.RecordId) => {
    editor().view.focus();

    const inserted = editor().commands.insertBacklink({ id });

    if (!inserted) {
      editor().commands.insertText({ text: `[[${id}]] ` });

      return;
    }

    editor().commands.insertText({ text: " " });
  };

  // Autocomplete emits valueChange and also runs its internal submit handler.
  // Deferring insertion avoids the submit deletion step removing the node.
  return (id: Model.RecordId) => queueMicrotask(() => insertBacklink(id));
}

// The default builder lowercases and strips punctuation; keep what was typed.
function rawQuery(match: RegExpExecArray) {
  return (match[1] ?? "").trim();
}

const filterTabs = (query: string) => {
  return (tabs: readonly BrowserExtension.TabCandidate[]): BrowserExtension.TabCandidate[] => {
    const needle = query.trim().toLowerCase();

    if (needle === "") return [...tabs];

    return tabs.filter(
      (tab) => tab.title.toLowerCase().includes(needle) || tab.url.toLowerCase().includes(needle),
    );
  };
};
