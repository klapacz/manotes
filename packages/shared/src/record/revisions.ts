import { Array, DateTime, Effect, Option, pipe } from "effect";
import * as Y from "yjs";
import type { EventRepo } from "../event.repo";
import { EventSchema } from "../event.schema";
import { MaterializerAttrs } from "../materializer/attrs.service";
import { ProsemirrorMaterializer } from "../prosemirror-materializer.utils";
import { toLocalDateString } from "../temporal/utils";
import { RecordDiffEngine, type RecordSnapshot, type RecordSnapshotAttrs } from "./diff";
import { RecordDoc } from "./doc";

export const DEFAULT_REVISION_GAP_MS = 5_000;

export type EventGroup = {
  readonly events: Array.NonEmptyReadonlyArray<EventRepo.Record>;
  readonly startedAt: DateTime.Utc;
  readonly endedAt: DateTime.Utc;
  readonly firstLocalSeq: number;
  readonly lastLocalSeq: number;
};

export type RecordRevision = {
  readonly id: string;
  readonly startedAt: DateTime.Utc;
  readonly endedAt: DateTime.Utc;
  readonly firstLocalSeq: number;
  readonly lastLocalSeq: number;
  readonly eventCount: number;
  readonly before: RecordSnapshot | null;
  readonly after: RecordSnapshot;
};

/**
 * Groups consecutive events (ordered by localSeq ASC) into revision bursts
 * separated by at least `gapMs` milliseconds.
 */
export function groupEvents(
  events: ReadonlyArray<EventRepo.Record>,
  options?: { readonly gapMs?: number },
): readonly EventGroup[] {
  if (!Array.isReadonlyArrayNonEmpty(events)) return [];

  const gapMs = options?.gapMs ?? DEFAULT_REVISION_GAP_MS;

  const initial: Array.NonEmptyReadonlyArray<Array.NonEmptyReadonlyArray<EventRepo.Record>> = [
    Array.of(Array.headNonEmpty(events)),
  ];

  const grouped = Array.reduce(Array.tailNonEmpty(events), initial, (groups, event) => {
    const current = Array.lastNonEmpty(groups);
    const prev = Array.lastNonEmpty(current);

    const deltaMs = Math.abs(
      DateTime.toEpochMillis(event.createdAt) - DateTime.toEpochMillis(prev.createdAt),
    );

    if (deltaMs > gapMs) return Array.append(groups, Array.of(event));

    return Array.append(Array.initNonEmpty(groups), Array.append(current, event));
  });

  return Array.map(grouped, makeGroup);
}

/**
 * Reconstructs a record's revisions from its event stream (ordered by localSeq ASC),
 * returning revisions newest-first with the initial creation at the bottom.
 */
export const reconstruct = Effect.fn("RecordRevisions.reconstruct")(function* (
  events: ReadonlyArray<EventRepo.Record>,
  options?: { readonly gapMs?: number },
) {
  const groups = groupEvents(events, options);
  const empty: readonly RecordRevision[] = [];

  if (groups.length === 0) return empty;

  const replayed = yield* Effect.acquireUseRelease(
    Effect.sync(() => RecordDoc.make().doc),
    (yDoc) => replayGroups(yDoc, groups),
    (yDoc) => Effect.sync(() => yDoc.destroy()),
  );

  return Array.reverse(replayed.revisions);
});

const replayGroups = Effect.fn("RecordRevisions.replayGroups")(function* (
  yDoc: Y.Doc,
  groups: readonly EventGroup[],
) {
  type ReplayState = {
    readonly date: Option.Option<string>;
    readonly previous: Option.Option<RecordSnapshot>;
    readonly revisions: readonly RecordRevision[];
  };

  const initial: ReplayState = {
    date: Option.none(),
    previous: Option.none(),
    revisions: [],
  };

  return yield* Effect.reduce(
    groups,
    () => initial,
    (state, group) => {
      return Effect.gen(function* () {
        const nextDate = yield* applyGroupEvents(yDoc, group.events);

        const resolvedDate = pipe(
          nextDate,
          Option.orElse(() => state.date),
          Option.getOrElse(() => toLocalDateString(Array.headNonEmpty(group.events).createdAt)),
        );

        const projection = yield* MaterializerAttrs.project({ yDoc });

        const snapshot: RecordSnapshot = {
          doc: ProsemirrorMaterializer.yDocToProseMirrorNode({ yDoc }),
          date: resolvedDate,
          attrs: snapshotAttrsFromProjection(projection),
        };

        const unchanged = Option.match(state.previous, {
          onNone: () => false,
          onSome: (prev) => RecordDiffEngine.snapshotEquals(prev, snapshot),
        });

        if (unchanged) return { ...state, date: Option.some(resolvedDate) };

        const revision: RecordRevision = {
          id: String(group.firstLocalSeq),
          startedAt: group.startedAt,
          endedAt: group.endedAt,
          firstLocalSeq: group.firstLocalSeq,
          lastLocalSeq: group.lastLocalSeq,
          eventCount: group.events.length,
          before: Option.getOrNull(state.previous),
          after: snapshot,
        };

        return {
          date: Option.some(resolvedDate),
          previous: Option.some(snapshot),
          revisions: Array.append(state.revisions, revision),
        };
      });
    },
  );
});

const applyGroupEvents = Effect.fn("RecordRevisions.applyGroupEvents")(function* (
  yDoc: Y.Doc,
  events: Array.NonEmptyReadonlyArray<EventRepo.Record>,
) {
  yield* Effect.forEach(
    Array.filter(events, (event) => event.type === "update"),
    (event) => Effect.sync(() => Y.applyUpdate(yDoc, event.payload)),
    { concurrency: 1, discard: true },
  );

  const latestDateEvent = Array.findLast(events, (event) => event.type === "date");

  if (Option.isNone(latestDateEvent)) return Option.none<string>();

  const decoded = yield* EventSchema.decodeDatePayload(
    new Uint8Array(latestDateEvent.value.payload),
  );

  return Option.some(decoded.date);
});

function makeGroup(events: Array.NonEmptyReadonlyArray<EventRepo.Record>): EventGroup {
  const first = Array.headNonEmpty(events);
  const last = Array.lastNonEmpty(events);

  return {
    events,
    startedAt: first.createdAt,
    endedAt: last.createdAt,
    firstLocalSeq: first.localSeq,
    lastLocalSeq: last.localSeq,
  };
}

function snapshotAttrsFromProjection(
  projection: Effect.Success<ReturnType<typeof MaterializerAttrs.project>>,
): RecordSnapshotAttrs {
  return {
    tag: projection.columns._tag,
    props: projection.props,
    prop_type: projection.columns.prop_type,
    prop_default: projection.columns.prop_default,
    prop_targets: projection.columns.prop_targets,
    owned_type: projection.columns.owned_type,
    owned_parent: projection.columns.owned_parent,
    rule_storage: projection.columns.rule_storage,
    rule_targets: projection.columns.rule_targets,
    rule_expects: projection.expects,
    preset_filter: projection.columns.preset_filter,
    preset_default: projection.columns.preset_default,
  };
}

export * as RecordRevisions from "./revisions";
