import type * as Model from "@manotes/model";
import type { JSX } from "@solidjs/web";
import { EffectStream } from "@manotes/shared/effect/stream";
import {
  RecordDiffEngine,
  type BodyDiffSegment,
  type RecordSnapshot,
  type RecordSnapshotAttrs,
} from "@manotes/shared/record/diff";
import { RecordFormat } from "@manotes/shared/record/format";
import { Array, Effect, Equivalence, Match, Option, Record, Stream } from "effect";
import type { ProseMirrorNode } from "prosekit/pm/model";
import { createMemo, For, Show } from "solid-js";
import { MatchTag, RecordCache, BranchRt } from "../../lib";
import { cx } from "../../lib/cva";
import { ReadOnlyDocView } from "./record-diff-doc";
import { RecordFields } from "./record-diff-fields";

export type Props = {
  variant?: "branch" | "revision";
  before: RecordSnapshot | null;
  after: RecordSnapshot;
  highlighted?: boolean;
};

export function RecordDiff(props: Props): JSX.Element {
  const before = createMemo(() => props.before, { equals: sameSnapshot });
  const after = createMemo(() => props.after, { equals: sameSnapshot });
  const header = createMemo(() => recordHeading(after().attrs));

  return (
    <div
      class={cx(
        "flex flex-col gap-2",
        !before() && "border-l-2 border-success-border bg-success-bg-subtle",
      )}
    >
      <Show
        when={before()}
        fallback={
          <InitialSnapshotView
            snapshot={after()}
            header={header()}
            highlighted={props.highlighted}
          />
        }
      >
        {(prev) => (
          <SnapshotDiffView
            before={prev()}
            showContext={props.variant === "branch"}
            after={after()}
            header={header()}
            highlighted={props.highlighted}
          />
        )}
      </Show>
    </div>
  );
}

function recordHeading(attrs: RecordSnapshotAttrs): Option.Option<string> {
  if (attrs.tag === "owned" && attrs.owned_type === "enum_option") {
    return Option.some("Enum option");
  }

  return Option.fromNullishOr(RecordFormat.kindLabel(attrs.tag));
}

function InitialSnapshotView(props: {
  snapshot: RecordSnapshot;
  header: Option.Option<string>;
  highlighted?: boolean;
}): JSX.Element {
  const fields = createMemo(() => {
    const visible = RecordDiffEngine.visibleFields(props.snapshot);

    return Array.filter(visible, (field) => field.key !== "tag" && field.key !== "owned_type");
  });

  return (
    <>
      <SnapshotBody doc={props.snapshot.doc} />
      <RecordFields added fields={fields()} header={props.header} highlighted={props.highlighted} />
    </>
  );
}

function SnapshotDiffView(props: {
  showContext: boolean;
  before: RecordSnapshot;
  after: RecordSnapshot;
  header: Option.Option<string>;
  highlighted?: boolean;
}): JSX.Element {
  const bodyDiff = createMemo(() => RecordDiffEngine.diffDocs(props.before.doc, props.after.doc));
  const fieldChanges = createMemo(() => RecordDiffEngine.diffFields(props.before, props.after));

  const contextFields = createMemo(() => {
    if (!props.showContext) return [];

    const unchangedField = (key: keyof RecordSnapshotAttrs) => {
      const alreadyShown = Array.some(fieldChanges(), (change) => change.key === key);

      if (alreadyShown) return [];

      const visible = RecordDiffEngine.visibleFields(props.after);

      return Array.filter(visible, (field) => field.key === key);
    };

    return Match.value(props.after.attrs.tag).pipe(
      Match.when("prop", () => unchangedField("prop_type")),
      Match.when("owned", () => unchangedField("owned_parent")),
      Match.orElse(() => []),
    );
  });

  const deletedBacklinkIds = createMemo(() => bodyDiff().deletedBacklinkIds, {
    equals: sameIdList,
  });

  const backlinkLabels = useBacklinkLabels(deletedBacklinkIds);

  return (
    <>
      <Show when={bodyDiff().hasChanges}>
        <div class="flex flex-col gap-1">
          <For each={bodyDiff().segments} keyed={false}>
            {(segment) => (
              <DiffSegmentView segment={segment()} backlinkLabels={backlinkLabels() ?? {}} />
            )}
          </For>
        </div>
      </Show>

      <Show when={props.showContext && !bodyDiff().hasChanges && fieldChanges().length > 0}>
        <SnapshotBody doc={props.after.doc} muted />
      </Show>

      <Show when={fieldChanges().length === 0 && !bodyDiff().hasChanges}>
        <p class="px-4 py-2 text-sm text-fg-subtle">No visible changes</p>
      </Show>

      <Show when={props.showContext || fieldChanges().length > 0}>
        <RecordFields
          fields={contextFields()}
          changes={fieldChanges()}
          header={props.header}
          highlighted={props.highlighted}
        />
      </Show>
    </>
  );
}

function DiffSegmentView(props: {
  segment: BodyDiffSegment;
  backlinkLabels: Readonly<Record<string, string>>;
}): JSX.Element {
  return (
    <MatchTag
      when={props.segment}
      cases={{
        unchanged: (seg) => <ReadOnlyDocView doc={seg().doc} class="px-4 py-0.5 text-fg-subtle" />,
        unchangedSummary: (seg) => (
          <div class="px-4 py-1 text-xs text-fg-subtle select-none">
            ⋯ {seg().count} unchanged {seg().count === 1 ? "block" : "blocks"}
          </div>
        ),
        inline: (seg) => (
          <ReadOnlyDocView
            doc={seg().afterDoc}
            inlineDiff={{
              insertions: seg().insertions,
              deletions: seg().deletions,
              backlinkLabels: props.backlinkLabels,
            }}
            class="px-4 py-0.5"
          />
        ),
        added: (seg) => <AddedBlock doc={seg().afterDoc} />,
        deleted: (seg) => <DeletedBlock doc={seg().beforeDoc} />,
        stacked: (seg) => (
          <div class="flex flex-col">
            <DeletedBlock doc={seg().beforeDoc} />
            <AddedBlock doc={seg().afterDoc} />
          </div>
        ),
      }}
    />
  );
}

function AddedBlock(props: { doc: ProseMirrorNode }): JSX.Element {
  return (
    <div class="border-l-2 border-success-border bg-success-bg-subtle">
      <ReadOnlyDocView doc={props.doc} class="px-4 py-1" />
    </div>
  );
}

function DeletedBlock(props: { doc: ProseMirrorNode }): JSX.Element {
  return (
    <div class="record-diff-block-del border-l-2 border-error-border bg-error-bg-subtle">
      <ReadOnlyDocView doc={props.doc} class="px-4 py-1" />
    </div>
  );
}

function SnapshotBody(props: { doc: ProseMirrorNode; muted?: boolean }): JSX.Element {
  return (
    <Show
      when={!isEmptyDoc(props.doc)}
      fallback={<p class="px-4 py-2 text-sm text-fg-subtle">Empty note</p>}
    >
      <ReadOnlyDocView doc={props.doc} class={cx("px-4 py-2", props.muted && "text-fg-subtle")} />
    </Show>
  );
}

function isEmptyDoc(doc: ProseMirrorNode): boolean {
  return (
    doc.childCount === 1 &&
    doc.firstChild?.type.name === "paragraph" &&
    doc.firstChild.content.size === 0
  );
}

function useBacklinkLabels(ids: () => readonly Model.RecordId[]) {
  return BranchRt.useStream(() => {
    const targetIds = ids();

    if (targetIds.length === 0) return Stream.succeed<Readonly<Record<string, string>>>({});

    return Effect.gen(function* () {
      const cache = yield* RecordCache.Service;

      const entries = yield* Effect.forEach(targetIds, (id) => {
        return cache.changes(id).pipe(
          Effect.map((stream) => {
            const labelStream = Stream.map(stream, (record) => {
              return Option.match(record, {
                onSome: RecordFormat.label,
                onNone: () => "[unavailable record]",
              });
            });

            return [id, labelStream] as const;
          }),
        );
      });

      return EffectStream.zipLatestRecord(Record.fromEntries(entries));
    }).pipe(Stream.unwrap);
  });
}

const sameIdList = Array.makeEquivalence<Model.RecordId>(Equivalence.String);

function sameSnapshot(a: RecordSnapshot | null, b: RecordSnapshot | null): boolean {
  if (a === b) return true;

  if (a === null || b === null) return false;

  return RecordDiffEngine.snapshotEquals(a, b);
}
