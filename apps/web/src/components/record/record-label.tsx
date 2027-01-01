import type * as Model from "@manotes/model";
import { BuiltinAttrs } from "@manotes/shared/builtin-attrs";
import { RecordFormat } from "@manotes/shared/record/format";
import { Option, Stream } from "effect";
import { createMemo, Errored, Loading, Show } from "solid-js";
import { RecordCache, BranchRt } from "../../lib";

type Props = { id: Model.RecordId; symbol?: string };

export function Root(props: Props) {
  return (
    <Show
      when={Option.getOrUndefined(BuiltinAttrs.find(props.id))}
      fallback={<StoredRecordLabel id={props.id} symbol={props.symbol} />}
    >
      {(def) => <Label text={def().title ?? "Untitled property"} symbol={props.symbol} />}
    </Show>
  );
}

function StoredRecordLabel(props: Props) {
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
        <Label text={label()} symbol={props.symbol} />
      </Loading>
    </Errored>
  );
}

function Label(props: { text: string; symbol?: string }) {
  return (
    <span class="min-w-0 truncate" title={props.text}>
      <Show when={props.symbol} fallback={props.text}>
        <span aria-hidden="true">{props.symbol}</span>
        <span class="sr-only">{props.text}</span>
      </Show>
    </span>
  );
}

export * as RecordLabel from "./record-label";
