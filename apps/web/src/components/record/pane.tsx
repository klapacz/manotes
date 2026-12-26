import type { ComponentProps } from "@solidjs/web";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import { Link } from "@tanstack/solid-router";
import { omit } from "solid-js";
import { MatchTag } from "../../lib";
import { callHandler } from "../../lib/call-handler";
import { PaneCursor } from "../../lib/record/pane.cursor";
import { PaneCtx } from "../../lib/record/pane.ctx";
import { PaneScroll } from "../../lib/record/pane.scroll";
import { RecordLinkScope, type RecordLinkRenderer } from "../../lib/record/link-component";
import { PaneBranches, PaneBranchReview } from "./pane-branches";
import { PaneRecord } from "./pane-record";
import { PaneRecordings } from "./pane-recordings";
import { PaneRevisions } from "./pane-revisions";
import { PaneStream } from "./pane-stream";

export function PaneGrid(props: ComponentProps<"main">) {
  return (
    <main
      {...props}
      class="flex h-full min-h-0 gap-8 snap-x snap-mandatory overflow-x-auto overflow-y-hidden px-[calc((100vw-min(var(--container-pane),100vw))/2)]"
    />
  );
}

export function Pane(props: { ref: (element: HTMLElement) => void }) {
  const ctx = PaneCtx.use();
  const pane = PaneCtx.usePane();
  const scroll = PaneScroll.use();

  const renderRecordLink: RecordLinkRenderer = (linkProps) => {
    const target = linkProps;
    const anchorProps = omit(linkProps, "id", "children", "onClick");
    const input = () => PaneSchema.make.record({ id: target.id });

    return (
      <Link
        {...PaneCtx.linkOptions(ctx, PaneCursor.openNext(input()))}
        {...anchorProps}
        onClick={(e) => {
          if (callHandler(e, target.onClick)) return;

          if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;

          const result = scroll.scrollToPane(input());

          if (result.found) e.preventDefault();
        }}
      >
        {target.children}
      </Link>
    );
  };

  return (
    <RecordLinkScope render={renderRecordLink}>
      <MatchTag
        when={pane()}
        cases={{
          branches: () => <PaneBranches ref={props.ref} />,
          branchReview: (review) => (
            <PaneBranchReview ref={props.ref} clientId={review().clientId} />
          ),
          recordings: () => <PaneRecordings.Root ref={props.ref} />,
          stream: () => <PaneStream ref={props.ref} />,
          record: () => <PaneRecord ref={props.ref} />,
          revisions: () => <PaneRevisions.Root ref={props.ref} />,
        }}
      />
    </RecordLinkScope>
  );
}
