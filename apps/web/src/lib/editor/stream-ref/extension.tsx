import type * as Model from "@manotes/model";
import { Filters } from "@manotes/shared/record/filters";
import { Link } from "@tanstack/solid-router";
import { Option, Stream } from "effect";
import { createFilterLabels, useFilters } from "../../filters";
import { defineSolidNodeView, type SolidNodeViewProps } from "@manotes/prosekit-solid";
import { createMemo, Errored } from "solid-js";
import { BranchRt } from "../..";
import { RecordCache } from "../../record-cache.service";
import { RecordFormat } from "../../record";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import { PaneNavigate } from "../../record/pane.navigate";
import { StreamRefSpec } from "@manotes/shared/editor/stream-ref/spec";

export function defineStreamRefRuntime() {
  return defineSolidNodeView({ name: "streamRef", component: StreamRefView });
}

export function createStreamRefLabel(attrs: () => StreamRefSpec.Attrs) {
  const registry = useFilters();
  const filters = createMemo(() => Filters.forStreams(registry()));
  const labels = createFilterLabels(() => StreamRefSpec.labels(attrs(), filters()));

  return () => labels().join(" · ");
}

function StreamRefView(props: SolidNodeViewProps) {
  const nextLink = PaneNavigate.useNextLink();
  const attrs = createMemo(() => StreamRefSpec.decodeAttrs(props.node.attrs));
  const label = createStreamRefLabel(attrs);

  return (
    <Errored fallback={null}>
      <Link
        {...nextLink(PaneSchema.make.stream(attrs()))}
        data-stream-ref={JSON.stringify(attrs())}
        contenteditable="false"
      >
        {label()}
      </Link>
    </Errored>
  );
}

export function createRecordLabel(id: () => Model.RecordId | undefined) {
  return BranchRt.useStream(() => {
    const recordId = id();

    if (!recordId) return Stream.succeed(undefined);

    return RecordCache.Service.use((cache) => cache.changes(recordId)).pipe(
      Stream.unwrap,
      Stream.map((record) => Option.getOrUndefined(Option.map(record, RecordFormat.label))),
    );
  });
}
