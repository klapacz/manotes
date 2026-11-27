import { diffArrays, type ArrayChange } from "diff";
import { Array, Data, pipe } from "effect";
import { ChangeSet, simplifyChanges, type TokenEncoder } from "prosemirror-changeset";
import { Mark, type Fragment, type ProseMirrorNode } from "prosekit/pm/model";
import { StepMap } from "prosekit/pm/transform";
import { BacklinkSpec } from "../editor/backlink/spec";
import type { RecordSchema } from "../record.schema";
import { diffFields, type RecordSnapshot } from "./diff-fields.internal";

export {
  diffFields,
  makeFieldLabel,
  makeFieldValue,
  snapshotFields,
  visibleFields,
  type FieldChange,
  type FieldLabel,
  type FieldValue,
  type ProjectedExpect,
  type ProjectedProp,
  type RecordSnapshot,
  type RecordSnapshotAttrs,
  type SnapshotField,
} from "./diff-fields.internal";

export type InlineInsertion =
  | { readonly kind: "text"; readonly from: number; readonly to: number }
  | { readonly kind: "node"; readonly from: number; readonly to: number };

export type InlineDeletion = {
  readonly pos: number;
  readonly content: Fragment;
};

export type BodyDiffSegment = Data.TaggedEnum<{
  unchanged: { readonly doc: ProseMirrorNode };
  unchangedSummary: { readonly count: number };
  inline: {
    readonly afterDoc: ProseMirrorNode;
    readonly insertions: readonly InlineInsertion[];
    readonly deletions: readonly InlineDeletion[];
  };
  added: { readonly afterDoc: ProseMirrorNode };
  deleted: { readonly beforeDoc: ProseMirrorNode };
  stacked: {
    readonly beforeDoc: ProseMirrorNode;
    readonly afterDoc: ProseMirrorNode;
  };
}>;

export const makeBodyDiffSegment = Data.taggedEnum<BodyDiffSegment>();

export type BodyDiff = {
  readonly hasChanges: boolean;
  readonly segments: readonly BodyDiffSegment[];
  readonly deletedBacklinkIds: readonly RecordSchema.Id[];
};

type DiffToken = Data.TaggedEnum<{
  char: { readonly char: number; readonly marks: readonly Mark[] };
  nodeStart: { readonly node: ProseMirrorNode };
  nodeEnd: { readonly type: ProseMirrorNode["type"] };
}>;

const makeDiffToken = Data.taggedEnum<DiffToken>();

/**
 * Rich ProseMirror token encoder that compares characters with marks + mark attrs,
 * node types with deeply compared node attrs + node marks, and distinct closing tokens.
 */
export const richEncoder: TokenEncoder<DiffToken> = {
  encodeCharacter(char: number, marks: readonly Mark[]) {
    return makeDiffToken.char({ char, marks });
  },
  encodeNodeStart(node: ProseMirrorNode) {
    return makeDiffToken.nodeStart({ node });
  },
  encodeNodeEnd(node: ProseMirrorNode) {
    return makeDiffToken.nodeEnd({ type: node.type });
  },
  compareTokens(a, b) {
    if (makeDiffToken.$is("char")(a)) {
      return makeDiffToken.$is("char")(b) && a.char === b.char && Mark.sameSet(a.marks, b.marks);
    }

    if (makeDiffToken.$is("nodeStart")(a)) {
      return makeDiffToken.$is("nodeStart")(b) && a.node.sameMarkup(b.node);
    }

    return makeDiffToken.$is("nodeEnd")(b) && a.type === b.type;
  },
};

export function diffDocs(
  before: ProseMirrorNode,
  after: ProseMirrorNode,
  options?: { readonly contextBlocks?: number },
): BodyDiff {
  if (before.eq(after)) return { hasChanges: false, segments: [], deletedBacklinkIds: [] };

  const schema = after.type.schema;

  const blockDiffs = diffArrays(topBlocks(before), topBlocks(after), {
    comparator: (a, b) => a.eq(b),
  });

  const rawSegments = buildBlockSegments(blockDiffs, schema);
  const segments = collapseUnchangedContext(rawSegments, options?.contextBlocks ?? 1, schema);

  const deletedBacklinkIds = pipe(
    segments,
    Array.flatMap((segment) => {
      return makeBodyDiffSegment.$is("inline")(segment)
        ? collectDeletedBacklinkIds(segment.deletions)
        : [];
    }),
    Array.dedupe,
  );

  return {
    hasChanges: true,
    segments,
    deletedBacklinkIds,
  };
}

export function snapshotEquals(a: RecordSnapshot, b: RecordSnapshot): boolean {
  return a.doc.eq(b.doc) && diffFields(a, b).length === 0;
}

type RawSegment = Data.TaggedEnum<{
  unchangedBlock: { readonly node: ProseMirrorNode };
  changed: { readonly segment: BodyDiffSegment };
}>;

const makeRawSegment = Data.taggedEnum<RawSegment>();

function topBlocks(doc: ProseMirrorNode): ProseMirrorNode[] {
  const blocks: ProseMirrorNode[] = [];

  for (let i = 0; i < doc.childCount; i++) blocks.push(doc.child(i));

  return blocks;
}

function buildBlockSegments(
  parts: readonly ArrayChange<ProseMirrorNode>[],
  schema: ProseMirrorNode["type"]["schema"],
): RawSegment[] {
  const segments: RawSegment[] = [];

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const next = parts[i + 1];

    if (part.removed && next?.added) {
      i++;

      if (part.value.length === next.value.length) {
        for (const [beforeBlock, afterBlock] of Array.zip(part.value, next.value)) {
          const inline = tryBuildInlineSegment(beforeBlock, afterBlock, schema);

          segments.push(
            makeRawSegment.changed({
              segment:
                inline ??
                makeBodyDiffSegment.stacked({
                  beforeDoc: schema.node("doc", null, [beforeBlock]),
                  afterDoc: schema.node("doc", null, [afterBlock]),
                }),
            }),
          );
        }
      } else {
        segments.push(
          makeRawSegment.changed({
            segment: makeBodyDiffSegment.stacked({
              beforeDoc: schema.node("doc", null, part.value),
              afterDoc: schema.node("doc", null, next.value),
            }),
          }),
        );
      }

      continue;
    }

    if (part.removed) {
      segments.push(
        makeRawSegment.changed({
          segment: makeBodyDiffSegment.deleted({ beforeDoc: schema.node("doc", null, part.value) }),
        }),
      );
      continue;
    }

    if (part.added) {
      segments.push(
        makeRawSegment.changed({
          segment: makeBodyDiffSegment.added({ afterDoc: schema.node("doc", null, part.value) }),
        }),
      );
      continue;
    }

    for (const node of part.value) segments.push(makeRawSegment.unchangedBlock({ node }));
  }

  return segments;
}

function tryBuildInlineSegment(
  beforeBlock: ProseMirrorNode,
  afterBlock: ProseMirrorNode,
  schema: ProseMirrorNode["type"]["schema"],
): BodyDiffSegment | null {
  if (!sameBlockSkeleton(beforeBlock, afterBlock)) return null;

  // Complex blocks (tables) always render stacked.
  if (beforeBlock.type.name === "table") return null;

  const beforeDoc = schema.node("doc", null, [beforeBlock]);
  const afterDoc = schema.node("doc", null, [afterBlock]);

  const changes = ChangeSet.create(beforeDoc, undefined, richEncoder).addSteps(
    afterDoc,
    [new StepMap([0, beforeDoc.content.size, afterDoc.content.size])],
    null,
  ).changes;

  const simplified = simplifyChanges(changes, afterDoc);
  const insertions: InlineInsertion[] = [];
  const deletions: InlineDeletion[] = [];

  for (const ch of simplified) {
    // Every change must stay strictly inside a single textblock on both sides,
    // and must not touch streamRef atoms (which render stacked so Solid views stay intact).
    if (!isPureInlineRange(beforeDoc, ch.fromA, ch.toA)) return null;

    if (!isPureInlineRange(afterDoc, ch.fromB, ch.toB)) return null;

    if (ch.fromA < ch.toA) {
      const content = extractInlineFragment(beforeDoc, ch.fromA, ch.toA);

      if (!content) return null;

      if (content.childCount > 0) deletions.push({ pos: ch.fromB, content });
    }

    if (ch.fromB < ch.toB) collectInlineInsertions(afterDoc, ch.fromB, ch.toB, insertions);
  }

  return makeBodyDiffSegment.inline({
    afterDoc,
    insertions,
    deletions,
  });
}

function sameBlockSkeleton(a: ProseMirrorNode, b: ProseMirrorNode): boolean {
  if (!a.sameMarkup(b)) return false;

  if (a.isTextblock && b.isTextblock) return true;

  if (a.isLeaf || b.isLeaf) return false;

  if (a.childCount !== b.childCount) return false;

  for (let i = 0; i < a.childCount; i++) {
    if (!sameBlockSkeleton(a.child(i), b.child(i))) return false;
  }

  return true;
}

function isPureInlineRange(doc: ProseMirrorNode, from: number, to: number): boolean {
  const $from = doc.resolve(from);
  const $to = doc.resolve(to);

  if (!$from.parent.isTextblock || !$to.parent.isTextblock) return false;

  if ($from.start() !== $to.start()) return false;

  if (from === to) return true;

  let ok = true;

  doc.nodesBetween(from, to, (node) => {
    if (!ok) return false;

    if (node.isInline && node.type.name === "streamRef") {
      ok = false;

      return false;
    }

    return true;
  });

  return ok;
}

function extractInlineFragment(doc: ProseMirrorNode, from: number, to: number): Fragment | null {
  let { openStart, openEnd, content } = doc.slice(from, to);

  while (openStart > 0 && openEnd > 0 && content.childCount === 1) {
    openStart--;
    openEnd--;
    content = content.child(0).content;
  }

  return openStart === 0 && openEnd === 0 ? content : null;
}

function collectDeletedBacklinkIds(deletions: readonly InlineDeletion[]): RecordSchema.Id[] {
  const ids: RecordSchema.Id[] = [];

  for (const deletion of deletions) {
    deletion.content.forEach((node) => {
      if (node.type.name === "backlink") ids.push(BacklinkSpec.decodeAttrs(node.attrs).id);
    });
  }

  return ids;
}

function collectInlineInsertions(
  doc: ProseMirrorNode,
  from: number,
  to: number,
  target: InlineInsertion[],
): void {
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isInline) return true;

    const segFrom = Math.max(from, pos);
    const segTo = Math.min(to, pos + node.nodeSize);

    if (segFrom >= segTo) return false;

    if (node.isText) {
      target.push({ kind: "text", from: segFrom, to: segTo });
    } else {
      target.push({ kind: "node", from: pos, to: pos + node.nodeSize });
    }

    return false;
  });
}

function collapseUnchangedContext(
  rawSegments: readonly RawSegment[],
  contextBlocks: number,
  schema: ProseMirrorNode["type"]["schema"],
): BodyDiffSegment[] {
  if (!Array.isReadonlyArrayNonEmpty(rawSegments)) return [];

  const runs = Array.groupWith(rawSegments, (a, b) => a._tag === b._tag);

  return Array.flatMap(runs, (run, runIndex) => {
    const first = Array.headNonEmpty(run);

    if (makeRawSegment.$is("changed")(first)) {
      return Array.flatMap(run, (seg) => (makeRawSegment.$is("changed")(seg) ? [seg.segment] : []));
    }

    const runNodes = Array.flatMap(run, (seg) => {
      return makeRawSegment.$is("unchangedBlock")(seg) ? [seg.node] : [];
    });

    const hasPrevChange = runIndex > 0;
    const hasNextChange = runIndex < runs.length - 1;
    const leadingCount = hasPrevChange ? contextBlocks : 0;
    const trailingCount = hasNextChange ? contextBlocks : 0;

    if (runNodes.length <= leadingCount + trailingCount + 1) {
      return [makeBodyDiffSegment.unchanged({ doc: schema.node("doc", null, runNodes) })];
    }

    const hiddenCount = runNodes.length - leadingCount - trailingCount;

    return [
      ...(leadingCount > 0
        ? [
            makeBodyDiffSegment.unchanged({
              doc: schema.node("doc", null, runNodes.slice(0, leadingCount)),
            }),
          ]
        : []),
      makeBodyDiffSegment.unchangedSummary({ count: hiddenCount }),
      ...(trailingCount > 0
        ? [
            makeBodyDiffSegment.unchanged({
              doc: schema.node("doc", null, runNodes.slice(runNodes.length - trailingCount)),
            }),
          ]
        : []),
    ];
  });
}

export * as RecordDiffEngine from "./diff";
