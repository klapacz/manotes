import * as Model from "@manotes/model";
import { Filters } from "@manotes/shared/record/filters";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import { Link } from "@tanstack/solid-router";
import { Option, Stream } from "effect";
import { Show } from "solid-js";
import { BranchRt, RecordCache } from "../../lib";
import { PaneNavigate } from "../../lib/record/pane.navigate";
import { ArrowUpRightIcon } from "../icons";
import { buttonVariants } from "../ui/button";
import { Surface } from "../ui/surface";
import { Focus } from "./focus";

export function pane(recordId: Model.RecordId) {
  return PaneSchema.make.stream({
    filter: [
      Model.makeFilterExpr.cmp({ val: [["link", "->", recordId], "exists", true] }),
      Filters.aliases.unarchived.make(),
    ],
    sort: "date",
    view: "full",
  });
}

export function Root(props: { recordId: Model.RecordId }) {
  const focus = Focus.useNode();
  const nextLink = PaneNavigate.useNextLink();

  const hasBacklinks = BranchRt.useStream(() => {
    const id = props.recordId;

    return RecordCache.Service.use((cache) => cache.changes(id)).pipe(
      Stream.unwrap,
      Stream.map(Option.exists((record) => record.hasBacklinks)),
      Stream.changes,
    );
  });

  return (
    <Show when={hasBacklinks()}>
      <Surface.Root highlighted={focus.highlightWithin()}>
        <Link
          {...nextLink(pane(props.recordId))}
          class={buttonVariants({ variant: "link", size: "xs" })}
        >
          Backlinks
          <ArrowUpRightIcon />
        </Link>
      </Surface.Root>
    </Show>
  );
}

export * as RecordBacklinks from "./record-backlinks";
