import { Array } from "effect";
import { BlockAlignment } from "./diff-align.internal";
import { StructuralDiff } from "./diff-structure.internal";

type Wrapper = BlockAlignment.Wrapper;

type Path = readonly Wrapper[];

type Row = { readonly path: Path; readonly change: StructuralDiff.Change };

const { Change, Structure } = StructuralDiff;

export function diff(
  matcher: ReturnType<typeof StructuralDiff.make>,
  left: readonly BlockAlignment.Entry[],
  right: readonly BlockAlignment.Entry[],
) {
  const pairs = matcher.align(left, right);
  const wrappers = matchWrappers(pairs);

  if (!wrappers) return;

  const { next, previous, markUnquotedList, wrap } = wrappers;
  const rows: Row[] = [];
  const removed = new Set<Wrapper>();
  let lastQuote: Wrapper | undefined;

  for (const pair of pairs) {
    const previousQuote = lastQuote;
    lastQuote = undefined;

    if (BlockAlignment.Pair.$is("added")(pair)) {
      rows.push({ path: pair.after.path, change: Change.added({ after: pair.after.node }) });
    } else if (BlockAlignment.Pair.$is("deleted")(pair)) {
      const path = pair.before.path.map((frame) => next.get(frame) ?? frame);
      rows.push({ path, change: Change.deleted({ before: pair.before.node }) });
    } else {
      const { before, after } = pair;
      const owner = before.path.findLast(isItem);
      const newOwner = after.path.findLast(isItem);

      // A matched container gaining an existing paragraph has no new marker to label.
      for (const frame of after.path) {
        if (frame !== newOwner && !isQuote(frame)) continue;
        const source = previous.get(frame);

        if (source && !before.path.includes(source)) return;
      }

      let structure: StructuralDiff.Structure | undefined;

      for (const frame of before.path) {
        if (frame !== owner && !isQuote(frame)) continue;
        const target = next.get(frame);

        if (target && after.path.includes(target)) continue;

        if (structure) return;

        if (isQuote(frame)) {
          const unquoted = Structure.unwrapped({ kind: "quote", first: previousQuote !== frame });
          lastQuote = frame;

          if (!markUnquotedList(frame, before.path, after.path, unquoted)) structure = unquoted;
        } else {
          // A generic label cannot convey a checkbox state or an ordered marker.
          if (frame.node.attrs.kind !== "toggle" || after.node.type.name !== "paragraph") return;

          if (removed.has(frame)) continue;
          structure = Structure.unwrapped({ kind: "list", first: true });
        }

        removed.add(frame);
      }

      rows.push({ path: after.path, change: matcher.compare(before.node, after.node, structure) });
    }
  }

  // Each pair contributes exactly one row. Never split a wrapper around a deletion.
  const seen = new Set<Wrapper>();

  function group(rows: readonly Row[], depth: number): StructuralDiff.Change[] | undefined {
    const changes: StructuralDiff.Change[] = [];
    let start = 0;

    while (start < rows.length) {
      const row = rows[start]!;
      const frame = row.path[depth];

      if (!frame) {
        changes.push(row.change);
        start++;
        continue;
      }

      if (seen.has(frame) || removed.has(frame)) return;
      seen.add(frame);
      let end = start + 1;

      while (end < rows.length && rows[end]!.path[depth] === frame) end++;

      const children = group(rows.slice(start, end), depth + 1);

      if (!children) return;
      const change = wrap(frame, children);

      if (!change) return;
      changes.push(change);
      start = end;
    }

    return changes;
  }

  // Only after matching the survivors do we know which quotes disappeared.
  // Keep deleted paragraphs in place without recreating those quotes around them.
  const review = rows.map((row) => {
    if (!Change.$is("deleted")(row.change)) return row;
    const path = row.path.filter((frame) => !isQuote(frame) || !removed.has(frame));

    return { path, change: row.change };
  });

  return group(review, 0);
}

function matchWrappers(pairs: readonly BlockAlignment.Pair[]) {
  const next = new Map<Wrapper, Wrapper>();
  const previous = new Map<Wrapper, Wrapper>();
  const paths = new Map<Wrapper, Path>();
  const structures = new Map<Wrapper, StructuralDiff.Structure>();

  function connect(left: Wrapper, right: Wrapper) {
    if (next.has(left) || previous.has(right)) return next.get(left) === right;
    next.set(left, right);
    previous.set(right, left);

    return true;
  }

  for (const pair of pairs) {
    if (!BlockAlignment.Pair.$is("matched")(pair)) continue;
    const left = pair.before.path;
    const right = pair.after.path;

    // A paragraph belongs to the innermost item. Its enclosing items are
    // identified by their own content, never by the text of their descendants.
    const a = left.findLast(isItem);
    const b = right.findLast(isItem);

    if (a && b) {
      paths.set(a, left);
      paths.set(b, right);

      if (!connect(a, b)) return;
    }

    const oldQuotes = left.filter(isQuote);
    const newQuotes = right.filter(isQuote);

    for (const [oldQuote, newQuote] of Array.zip(oldQuotes, newQuotes)) {
      if (!connect(oldQuote, newQuote)) return;
      const wasInsideItem = a && left.indexOf(a) < left.indexOf(oldQuote);
      const isInsideItem = b && right.indexOf(b) < right.indexOf(newQuote);

      if (a && b && wasInsideItem !== isInsideItem) structures.set(newQuote, Structure.moved());
    }
  }

  for (const [right, left] of previous) {
    if (!isItem(right) || structures.has(right)) continue;
    const before = paths.get(left)!.filter(isList);
    const after = paths.get(right)!.filter(isList);
    const oldParent = before.slice(0, -1).findLast(isItem);
    const newParent = after.slice(0, -1).findLast(isItem);
    const sameParent = oldParent ? newParent && next.get(oldParent) === newParent : !newParent;
    const oldGap = oldParent ? before.length - before.lastIndexOf(oldParent) : before.length;
    const newGap = newParent ? after.length - after.lastIndexOf(newParent) : after.length;
    const levels = after.length - before.length;

    // Moving a subtree only changes the relationship at its root.
    if (sameParent && oldGap === newGap) continue;

    if (levels > 0) structures.set(right, Structure.indented({ levels }));
    else if (levels < 0) structures.set(right, Structure.outdented({ levels: -levels }));
    else structures.set(right, Structure.moved());
  }

  // Include the marker when the quote enclosed the whole item. Preserve a
  // movement label by leaving the unquote highlight on the text in that case.
  function markUnquotedList(
    quote: Wrapper,
    before: Path,
    after: Path,
    change: StructuralDiff.Structure,
  ) {
    const item = before.slice(before.indexOf(quote) + 1).find(isItem);
    const list = item && next.get(item);

    if (!list || !after.includes(list)) return false;
    const existing = structures.get(list);

    if (existing) return Structure.$is("unwrapped")(existing);
    structures.set(list, change);

    return true;
  }

  function wrap(
    frame: Wrapper,
    children: StructuralDiff.Change[],
  ): StructuralDiff.Change | undefined {
    const node = frame.node;
    const original = previous.get(frame);
    const before = original?.node ?? node;

    if (!original && children.every(Change.$is("added"))) return Change.added({ after: node });

    if (children.every(Change.$is("deleted"))) {
      if (
        original ||
        children.length !== node.childCount ||
        !children.every((child, i) => child.before === node.child(i))
      ) {
        return;
      }

      return Change.deleted({ before: node });
    }

    let structure = structures.get(frame);
    const newParent = isItem(frame) && children[0] && Change.$is("added")(children[0]);

    if (!original && !frame.headless && !newParent) structure = Structure.wrapped();

    const attrs = StructuralDiff.changedAttrs(before, node).filter(
      (attr) => attr.key !== "order" || original?.startOrder !== frame.startOrder,
    );

    if (!structure && !attrs.length && children.every(Change.$is("unchanged"))) {
      return Change.unchanged({ node });
    }

    return Change.modified({ before, after: node, structure, children, attrs, inline: [] });
  }

  return { next, previous, markUnquotedList, wrap };
}

function isQuote(frame: Wrapper) {
  return frame.node.type.name === "blockquote";
}

function isList(frame: Wrapper) {
  return frame.node.type.name === "list";
}

function isItem(frame: Wrapper) {
  return isList(frame) && !frame.headless;
}

export * as WrapperDiff from "./diff-wrappers.internal";
