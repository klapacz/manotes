import type { ComponentProps } from "@solidjs/web";
import type { RecordRepo } from "@manotes/shared/record.repo";
import { getRouteApi } from "@tanstack/solid-router";
import { Option, Stream } from "effect";
import { Errored, Loading, Show } from "solid-js";
import Editor from "../../editor";
import { RecordCache, BranchRt } from "../../lib";
import { RecordLink } from "../../lib/record/link";
import { RecordCreate } from "./record-create";
import { PaneCtx } from "../../lib/record/pane.ctx";
import {
  readingColumn,
  RecordActions,
  RecordShell,
  PaneEmptyState,
  PaneHeader,
  PaneShell,
} from "./shared";
import { Focus } from "./focus";

const route = getRouteApi("/$graph/");

export function PaneRecord(props: ComponentProps<"section">) {
  const navigate = route.useNavigate();
  const focus = Focus.use();
  const createRecord = RecordCreate.useCreateRecord();

  const handleCreate = () => {
    return createRecord({}, (record) => void navigate(RecordLink.getOptions({ id: record.id })));
  };

  const pane = PaneCtx.useRecord();

  const record = BranchRt.useStream(() => {
    const id = pane().id;

    return RecordCache.Service.use((cache) => cache.changes(id)).pipe(
      Stream.unwrap,
      Stream.map(Option.getOrNull),
    );
  });

  const fid = Focus.useId();

  // Entering the pane enters its only record, like a stream entering a row.
  const fnode = Focus.createNode(() => ({
    id: fid.pane(),
    focus: (element) => {
      Focus.focusBrowseTarget(element);
      focus.request(fid.record(pane().id));
    },
  }));

  fnode.registerShortcuts([
    {
      key: RecordCreate.shortcut,
      handler: () => {
        handleCreate();

        return true;
      },
    },
  ]);

  return (
    <Focus.NodeProvider node={fnode}>
      <Focus.Element as={PaneShell} {...props}>
        <PaneHeader onCreate={handleCreate}>
          <span class="text-[0.9rem] font-[620] tracking-tight">Document</span>
        </PaneHeader>
        <Errored fallback={<PaneEmptyState>Failed to load record.</PaneEmptyState>}>
          <Loading fallback={null}>
            <Show
              when={record()}
              // Only claim the record is missing once the query has answered;
              // rendering the fallback while loading flashes it on every pane open.
              fallback={<PaneEmptyState>Record not found.</PaneEmptyState>}
            >
              {(record) => <PaneRecordInner record={record()} />}
            </Show>
          </Loading>
        </Errored>
      </Focus.Element>
    </Focus.NodeProvider>
  );
}

function PaneRecordInner(props: { record: RecordRepo.Meta }) {
  const fnode = Focus.createRecordNode(
    () => props.record.id,
    () => ({ focus: Focus.focusBrowseTarget }),
  );

  return (
    <Focus.NodeProvider node={fnode}>
      <Focus.Element class={[readingColumn, "overflow-y-auto"]}>
        <RecordShell class="data-highlighted:bg-transparent">
          <RecordActions record={props.record} />
          <Editor recordId={props.record.id} style={{ "min-height": "30svh" }} />
        </RecordShell>
      </Focus.Element>
    </Focus.NodeProvider>
  );
}
