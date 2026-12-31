import type * as Model from "@manotes/model";
import type { Accessor, ParentProps } from "solid-js";
import { BranchRt, createAtomResultStore, createSyncedAtom } from "../../lib";
import { SyncedAttrs } from "../../lib/editor/synced-attrs";
import { RecordLink } from "../../lib/record/link-component";
import { Alert } from "../ui/alert";
import { Button } from "../ui/button";
import { RecordLabel } from "./record-label";

export function useRecord(recordId: Accessor<Model.RecordId>) {
  const id = createSyncedAtom(recordId);

  return createAtomResultStore(
    BranchRt.bind((rt) => rt.atom((get) => SyncedAttrs.watch({ id: get(id) }))),
  );
}

export function Root(props: ParentProps<{ modified: boolean }>) {
  return (
    <div class="px-6 py-3 @max-[29rem]/pane:px-3">
      <Alert
        variant={props.modified ? "warning" : "default"}
        class="flex flex-wrap items-center gap-2 px-3 py-2"
      >
        {props.children}
      </Alert>
    </div>
  );
}

export function Title(props: ParentProps<{ id: Model.RecordId }>) {
  return (
    <span class="flex min-w-0 flex-1 gap-1">
      {props.children}
      <RecordLink id={props.id} class="min-w-0 hover:underline">
        <RecordLabel.Root id={props.id} />
      </RecordLink>
    </span>
  );
}

export function Actions(props: { disabled: boolean; onDiscard: () => void; onSave: () => void }) {
  return (
    <>
      <Button variant="ghost" size="sm" onClick={props.onDiscard} disabled={props.disabled}>
        Discard
      </Button>
      <Button
        variant="outline"
        size="sm"
        class="border-warning-border bg-warning-control text-warning-fg hover:bg-warning-control-hover"
        onClick={props.onSave}
        disabled={props.disabled}
      >
        Save
      </Button>
    </>
  );
}

export * as FilterHeader from "./filter-header";
