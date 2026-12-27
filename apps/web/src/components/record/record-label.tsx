import type * as Model from "@manotes/model";
import { BuiltinAttrs } from "@manotes/shared/builtin-attrs";
import { RecordFormat } from "@manotes/shared/record/format";
import { Option, Stream } from "effect";
import { createMemo, Errored, Loading, Show } from "solid-js";
import { RecordCache, BranchRt } from "../../lib";

export function Root(props: { id: Model.RecordId }) {
  return (
    <Show
      when={Option.getOrUndefined(BuiltinAttrs.find(props.id))}
      fallback={<StoredRecordLabel id={props.id} />}
    >
      {(def) => <Label text={def().title ?? "Untitled property"} />}
    </Show>
  );
}

function StoredRecordLabel(props: { id: Model.RecordId }) {
  const record = BranchRt.useStream(() => {
    const id = props.id;

    return RecordCache.Service.use((cache) => cache.changes(id)).pipe(Stream.unwrap);
  });

  const label = createMemo(() => {
    return Option.match(record(), {
      onNone: () => "Unavailable record",
      onSome: RecordFormat.queryLabel,
    });
  });

  return (
    <Errored fallback={<Label text="Unable to load record" />}>
      <Loading fallback={<Label text="" />}>
        <Label text={label()} />
      </Loading>
    </Errored>
  );
}

function Label(props: { text: string }) {
  return (
    <span class="min-w-0 truncate" title={props.text}>
      {props.text}
    </span>
  );
}

export * as RecordLabel from "./record-label";
