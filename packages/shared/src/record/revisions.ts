import { Array, DateTime, Effect, Option } from "effect";
import * as Y from "yjs";
import type { OplogTables } from "../oplog.tables";
import { MaterializerAttrs } from "../materializer/attrs.service";
import { ProsemirrorMaterializer } from "../prosemirror-materializer.utils";
import { toLocalDateString } from "../temporal/utils";
import { RecordDateExpr } from "./date-expr.internal";
import { RecordDiffEngine, type RecordSnapshot, type RecordSnapshotAttrs } from "./diff";
import { RecordDoc } from "./doc";

export const DEFAULT_REVISION_GAP_MS = 5_000;

export type RecordOpGroup = {
  readonly ops: Array.NonEmptyReadonlyArray<OplogTables.RecordOp>;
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
  readonly opCount: number;
  readonly before: RecordSnapshot | null;
  readonly after: RecordSnapshot;
};

/**
 * Groups consecutive ops (ordered by localSeq ASC) into revision bursts
 * separated by more than `gapMs` milliseconds.
 */
export function groupRecordOps(
  ops: ReadonlyArray<OplogTables.RecordOp>,
  options?: { readonly gapMs?: number },
): readonly RecordOpGroup[] {
  if (!Array.isReadonlyArrayNonEmpty(ops)) return [];

  const gapMs = options?.gapMs ?? DEFAULT_REVISION_GAP_MS;

  const initial: Array.NonEmptyReadonlyArray<Array.NonEmptyReadonlyArray<OplogTables.RecordOp>> = [
    Array.of(Array.headNonEmpty(ops)),
  ];

  const grouped = Array.reduce(Array.tailNonEmpty(ops), initial, (groups, op) => {
    const current = Array.lastNonEmpty(groups);
    const prev = Array.lastNonEmpty(current);

    const deltaMs = Math.abs(
      DateTime.toEpochMillis(op.createdAt) - DateTime.toEpochMillis(prev.createdAt),
    );

    if (deltaMs > gapMs) return Array.append(groups, Array.of(op));

    return Array.append(Array.initNonEmpty(groups), Array.append(current, op));
  });

  return Array.map(grouped, makeGroup);
}

/**
 * Reconstructs a record's revisions from its operation stream (ordered by localSeq ASC),
 * returning revisions newest-first with the initial creation at the bottom.
 */
export const reconstruct = Effect.fn("RecordRevisions.reconstruct")(function* (
  ops: ReadonlyArray<OplogTables.RecordOp>,
  options?: { readonly gapMs?: number },
) {
  const groups = groupRecordOps(ops, options);
  const empty: readonly RecordRevision[] = [];

  if (!Array.isReadonlyArrayNonEmpty(groups)) return empty;

  const replayed = yield* Effect.acquireUseRelease(
    Effect.sync(() => RecordDoc.make().doc),
    (yDoc) => replayGroups(yDoc, groups),
    (yDoc) => Effect.sync(() => yDoc.destroy()),
  );

  return Array.reverse(replayed.revisions);
});

const replayGroups = Effect.fn("RecordRevisions.replayGroups")(function* (
  yDoc: Y.Doc,
  groups: Array.NonEmptyReadonlyArray<RecordOpGroup>,
) {
  const createdDate = toLocalDateString(
    Array.headNonEmpty(Array.headNonEmpty(groups).ops).createdAt,
  );

  type ReplayState = {
    readonly previous: Option.Option<RecordSnapshot>;
    readonly revisions: readonly RecordRevision[];
  };

  const initial: ReplayState = {
    previous: Option.none(),
    revisions: [],
  };

  return yield* Effect.reduce(
    groups,
    () => initial,
    (state, group) => {
      return Effect.gen(function* () {
        yield* Effect.forEach(
          group.ops,
          (op) => Effect.sync(() => Y.applyUpdate(yDoc, op.payload)),
          { concurrency: 1, discard: true },
        );

        const snapshot = yield* takeSnapshot({ yDoc, createdDate });

        const unchanged = Option.match(state.previous, {
          onNone: () => false,
          onSome: (prev) => RecordDiffEngine.snapshotEquals(prev, snapshot),
        });

        if (unchanged) return state;

        const revision: RecordRevision = {
          id: String(group.firstLocalSeq),
          startedAt: group.startedAt,
          endedAt: group.endedAt,
          firstLocalSeq: group.firstLocalSeq,
          lastLocalSeq: group.lastLocalSeq,
          opCount: group.ops.length,
          before: Option.getOrNull(state.previous),
          after: snapshot,
        };

        return {
          previous: Option.some(snapshot),
          revisions: Array.append(state.revisions, revision),
        };
      });
    },
  );
});

export const takeSnapshot = Effect.fn("RecordRevisions.takeSnapshot")(function* (input: {
  readonly yDoc: Y.Doc;
  readonly createdDate: string;
}) {
  const projection = yield* MaterializerAttrs.project({ yDoc: input.yDoc });

  return {
    doc: ProsemirrorMaterializer.yDocToProseMirrorNode({ yDoc: input.yDoc }),
    date: RecordDateExpr.resolveEffectiveDate(projection.props, input.createdDate),
    attrs: snapshotAttrsFromProjection(projection),
  };
});

function makeGroup(ops: Array.NonEmptyReadonlyArray<OplogTables.RecordOp>): RecordOpGroup {
  const first = Array.headNonEmpty(ops);
  const last = Array.lastNonEmpty(ops);

  return {
    ops,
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
