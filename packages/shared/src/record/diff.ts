import type * as Model from "@manotes/model";
import { Array, Data, Match, Option, pipe } from "effect";
import { Fragment, type ProseMirrorNode } from "prosekit/pm/model";
import { BlockAlignment } from "./diff-align.internal";
import { WrapperDiff } from "./diff-wrappers.internal";
import { StructuralDiff } from "./diff-structure.internal";
import { decodeResolvedAppListAttrs } from "../editor/list/spec";
import { BacklinkSpec } from "../editor/backlink/spec";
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

export type BlockDecoration = {
  readonly kind: "added" | "deleted";
  readonly from: number;
  readonly to: number;
};

export type ListMarker = "bullet" | "checked" | "unchecked";

export const Structure = StructuralDiff.Structure;

export type BlockAttribute = Data.TaggedEnum<{
  structure: { readonly change: StructuralDiff.Structure };
  collapsed: { readonly after: boolean };
  level: { readonly before: number; readonly after: number };
  listMarker: { readonly before: ListMarker; readonly after: ListMarker };
  language: { readonly before: string; readonly after: string };
}>;

export const BlockAttribute = Data.taggedEnum<BlockAttribute>();

export type AttributeDecoration = {
  readonly from: number;
  readonly to: number;
  readonly attribute: BlockAttribute;
};

export type BodyDiffSegment = Data.TaggedEnum<{
  unchanged: { readonly doc: ProseMirrorNode };
  unchangedSummary: { readonly count: number };
  inline: {
    readonly doc: ProseMirrorNode;
    readonly attributes: readonly AttributeDecoration[];
    readonly blocks: readonly BlockDecoration[];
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
  readonly deletedBacklinkIds: readonly Model.RecordId[];
};

export function diffDocs(
  before: ProseMirrorNode,
  after: ProseMirrorNode,
  options?: { readonly contextBlocks?: number },
): BodyDiff {
  if (before.eq(after)) return { hasChanges: false, segments: [], deletedBacklinkIds: [] };

  const segments = buildSegments(before, after, options?.contextBlocks ?? 1);

  if (!segments.length) return { hasChanges: false, segments: [], deletedBacklinkIds: [] };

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
  const sameBody = a.doc.eq(b.doc) || forComparison(a.doc).eq(forComparison(b.doc));

  return sameBody && diffFields(a, b).length === 0;
}

type Modified = Extract<StructuralDiff.Change, { _tag: "modified" }>;

// The editor stores null for automatic numbering and Markdown writes explicit
// numbers. Only a custom start on the first sibling affects the document.
function forComparison(parent: ProseMirrorNode): ProseMirrorNode {
  let changed = false;

  const nodes = parent.content.content.map((child, index) => {
    if (child.type.name !== "list" && child.type.name !== "blockquote") return child;
    let node = forComparison(child);

    if (node.type.name === "list" && node.attrs.order !== null) {
      const first = index === 0 || parent.child(index - 1).attrs.kind !== "ordered";
      const attrs = decodeResolvedAppListAttrs(node.attrs);

      if (!first || attrs.kind !== "ordered" || attrs.order === 1) {
        node = node.type.create({ ...attrs, order: null }, node.content, node.marks);
      }
    }

    if (node !== child) changed = true;

    return node;
  });

  return changed ? parent.copy(Fragment.fromArray(nodes)) : parent;
}

// Each segment starts a fresh editor and CSS counter. Carry the displayed
// number across segment boundaries, respecting a custom start on the first item.
function numberForReview(doc: ProseMirrorNode) {
  if (!doc.content.content.some((node) => node.attrs.kind === "ordered")) return doc;
  let order: number | null = null;

  const nodes = doc.content.content.map((node) => {
    if (node.attrs.kind !== "ordered") {
      order = null;

      return node;
    }

    const attrs = decodeResolvedAppListAttrs(node.attrs);
    order = order === null ? (attrs.order ?? 1) : order + 1;

    if (order === attrs.order) return node;

    return node.type.create({ ...attrs, order }, node.content, node.marks);
  });

  return doc.copy(Fragment.fromArray(nodes));
}

function buildSegments(original: ProseMirrorNode, result: ProseMirrorNode, contextBlocks: number) {
  const ranges = BlockAlignment.ranges(
    forComparison(original).content.content,
    forComparison(result).content.content,
    (a, b) => a.eq(b),
  );

  const before = numberForReview(original);
  const after = numberForReview(result);
  const schema = after.type.schema;
  const matcher = StructuralDiff.make();
  const { Change } = StructuralDiff;

  const segments = Array.flatMap(ranges, ({ left, right, unchanged }, index): BodyDiffSegment[] => {
    const nodes = after.content.content.slice(right.start, right.end);

    // A surviving paragraph can have lost a quote or list. Only fold context
    // outside the changed range, where the whole original block still matches.
    if (unchanged) {
      const leading = index > 0 ? contextBlocks : 0;
      const trailing = index < ranges.length - 1 ? contextBlocks : 0;

      return unchangedSegments(nodes, leading, trailing, schema);
    }

    const changes = WrapperDiff.diff(
      matcher,
      BlockAlignment.entries(before, left.start, left.end),
      BlockAlignment.entries(after, right.start, right.end),
    );

    if (changes && Array.isReadonlyArrayNonEmpty(changes)) {
      const runs = Array.groupWith(changes, (a, b) => a._tag === b._tag);

      const rendered = Array.flatMap(runs, (run): (BodyDiffSegment | null)[] => {
        if (Array.every(run, Change.$is("unchanged"))) {
          const content = Array.map(run, (change) => change.node);

          return [makeBodyDiffSegment.unchanged({ doc: schema.node("doc", null, content) })];
        }

        if (Array.every(run, Change.$is("added"))) {
          const content = Array.map(run, (change) => change.after);

          return [makeBodyDiffSegment.added({ afterDoc: schema.node("doc", null, content) })];
        }

        if (Array.every(run, Change.$is("deleted"))) {
          const content = Array.map(run, (change) => change.before);

          return [makeBodyDiffSegment.deleted({ beforeDoc: schema.node("doc", null, content) })];
        }

        return [modifiedSegment(Array.filter(run, Change.$is("modified")))];
      });

      if (rendered.every((part) => part !== null)) return rendered;
    }

    // Only the original slices contain both sides after a child changes parent.
    return [
      makeBodyDiffSegment.stacked({
        beforeDoc: schema.node("doc", null, before.content.content.slice(left.start, left.end)),
        afterDoc: schema.node("doc", null, nodes),
      }),
    ];
  });

  const contextOnly = segments.every((segment) => {
    return (
      makeBodyDiffSegment.$is("unchanged")(segment) ||
      makeBodyDiffSegment.$is("unchangedSummary")(segment)
    );
  });

  return contextOnly ? [] : segments;
}

function unchangedSegments(
  nodes: readonly ProseMirrorNode[],
  leading: number,
  trailing: number,
  schema: ProseMirrorNode["type"]["schema"],
): BodyDiffSegment[] {
  const unchanged = (content: readonly ProseMirrorNode[]) => {
    return makeBodyDiffSegment.unchanged({ doc: schema.node("doc", null, content) });
  };

  const hidden = nodes.length - leading - trailing;

  if (hidden <= 1) return [unchanged(nodes)];

  const segments: BodyDiffSegment[] = [];

  if (leading > 0) segments.push(unchanged(nodes.slice(0, leading)));
  segments.push(makeBodyDiffSegment.unchangedSummary({ count: hidden }));

  if (trailing > 0) segments.push(unchanged(nodes.slice(-trailing)));

  return segments;
}

function modifiedSegment(changes: readonly Modified[]) {
  const blocks: BlockDecoration[] = [];
  const insertions: InlineInsertion[] = [];
  const deletions: InlineDeletion[] = [];
  const attributes: AttributeDecoration[] = [];

  // Positions are relative to the review document, which also includes removed rows.
  function visit(current: Modified, pos: number): ProseMirrorNode | null {
    const node = build(current, pos);

    if (!node) return null;
    const to = pos + node.nodeSize;

    if (current.structure) {
      const attribute = BlockAttribute.structure({ change: current.structure });
      attributes.push({ from: pos, to, attribute });
    }

    const attrs = Array.filter(current.attrs, (attr) => attr.key !== "collapsed");

    if (attrs.length !== current.attrs.length) {
      const after = decodeResolvedAppListAttrs(node.attrs).collapsed;
      attributes.push({ from: pos, to, attribute: BlockAttribute.collapsed({ after }) });
    }

    if (attrs.length) {
      const attribute = blockAttribute(current, attrs);

      if (Option.isNone(attribute)) return null;
      attributes.push({ from: pos, to, attribute: attribute.value });
    }

    return node;
  }

  function build(current: Modified, pos: number): ProseMirrorNode | null {
    const start = pos + 1;

    if (current.after.isTextblock) {
      for (const range of current.inline) {
        const removed = current.before.content.cut(range.fromA, range.toA);
        const added = current.after.content.cut(range.fromB, range.toB);

        // Stream references need their live node views on both sides.
        if (hasStreamRef(removed) || hasStreamRef(added)) return null;

        const pos = start + range.fromB;

        if (removed.size > 0) deletions.push({ pos, content: removed });

        added.forEach((node, offset) => {
          const from = pos + offset;
          const kind = node.isText ? "text" : "node";
          insertions.push({ kind, from, to: from + node.nodeSize });
        });
      }

      return current.after;
    }

    let offset = start;
    const children: ProseMirrorNode[] = [];

    for (const child of current.children) {
      const node = StructuralDiff.Change.$match(child, {
        unchanged: ({ node }) => node,
        modified: (nested) => visit(nested, offset),
        added: ({ after }) => decorate(after, offset, "added"),
        deleted: ({ before }) => decorate(before, offset, "deleted"),
      });

      if (!node) return null;
      children.push(node);
      offset += node.nodeSize;
    }

    const content = Fragment.fromArray(children);

    if (!current.after.type.validContent(content)) return null;

    return current.after.copy(content);
  }

  function decorate(node: ProseMirrorNode, from: number, kind: BlockDecoration["kind"]) {
    // A deleted item in a nested run would still increment the CSS counter.
    if (kind === "deleted" && node.attrs.kind === "ordered") return null;

    // Merging two column layouts can produce a ragged table or a second header.
    if (node.type.name === "tableCell" || node.type.name === "tableHeaderCell") return null;

    if (node.type.name === "tableRow" && node.firstChild?.type.name === "tableHeaderCell") {
      return null;
    }

    blocks.push({ kind, from, to: from + node.nodeSize });

    return node;
  }

  const content: ProseMirrorNode[] = [];
  let pos = 0;

  for (const change of changes) {
    const node = visit(change, pos);

    if (!node) return null;
    content.push(node);
    pos += node.nodeSize;
  }

  if (!Array.isReadonlyArrayNonEmpty(content)) return null;

  return makeBodyDiffSegment.inline({
    doc: content[0].type.schema.node("doc", null, content),
    attributes,
    blocks,
    insertions,
    deletions,
  });
}

function blockAttribute(change: Modified, attrs: Modified["attrs"]): Option.Option<BlockAttribute> {
  if (change.after.type.name === "list") {
    if (!Array.every(attrs, (attr) => attr.key === "kind" || attr.key === "checked")) {
      return Option.none();
    }

    const before = listMarker(change.before);
    const after = listMarker(change.after);

    if (Option.isNone(before) || Option.isNone(after) || before.value === after.value) {
      return Option.none();
    }

    return Option.some(BlockAttribute.listMarker({ before: before.value, after: after.value }));
  }

  const [attr] = attrs;

  if (!attr || attrs.length !== 1) return Option.none();

  return Match.value(attr).pipe(
    Match.when({ key: "level", before: Match.number, after: Match.number }, ({ before, after }) => {
      return BlockAttribute.level({ before, after });
    }),
    Match.when(
      { key: "language", before: Match.string, after: Match.string },
      ({ before, after }) => BlockAttribute.language({ before, after }),
    ),
    Match.option,
  );
}

function listMarker(node: ProseMirrorNode): Option.Option<ListMarker> {
  const attrs = decodeResolvedAppListAttrs(node.attrs);

  if (attrs.kind === "toggle") return Option.some("bullet");

  if (attrs.kind === "task") return Option.some(attrs.checked ? "checked" : "unchecked");

  return Option.none();
}

function hasStreamRef(fragment: Fragment) {
  return Array.some(fragment.content, (node) => node.type.name === "streamRef");
}

function collectDeletedBacklinkIds(deletions: readonly InlineDeletion[]): Model.RecordId[] {
  const ids: Model.RecordId[] = [];

  for (const deletion of deletions) {
    deletion.content.forEach((node) => {
      if (node.type.name === "backlink") ids.push(BacklinkSpec.decodeAttrs(node.attrs).id);
    });
  }

  return ids;
}

export * as RecordDiffEngine from "./diff";
