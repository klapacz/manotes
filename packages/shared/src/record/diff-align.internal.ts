import { diffArrays } from "diff";
import { Array, Data } from "effect";
import type { ProseMirrorNode as Node } from "prosekit/pm/model";

// Each occurrence gets its own frame, even when two siblings reuse the same node.
export type Wrapper = {
  readonly node: Node;
  readonly headless: boolean;
  readonly startOrder: number;
};

export type Entry = {
  readonly node: Node;
  readonly path: readonly Wrapper[];
};

export type Pair = Data.TaggedEnum<{
  added: { after: Entry };
  deleted: { before: Entry };
  matched: { before: Entry; after: Entry };
}>;

export const Pair = Data.taggedEnum<Pair>();

export function single(node: Node): Entry {
  return { node, path: [] };
}

export function entries(doc: Node, start = 0, end = doc.childCount) {
  const blocks: Entry[] = [];

  function visit(parent: Node, index: number, path: readonly Wrapper[]) {
    const node = parent.child(index);

    if (node.type.name !== "list" && node.type.name !== "blockquote") {
      blocks.push({ node, path });

      return;
    }

    // Repeated Tab inserts a list around a list, without a marker of its own.
    const headless = node.type.name === "list" && node.firstChild?.type === node.type;
    // Only the first item of a numbered run controls its starting number.
    const ordered = node.attrs.kind === "ordered";
    const first = ordered && (!index || parent.child(index - 1).attrs.kind !== "ordered");
    const startOrder = first ? Number(node.attrs.order ?? 1) : 1;
    const nested = Array.append(path, { node, headless, startOrder });
    node.forEach((_, __, i) => visit(node, i, nested));
  }

  for (let i = start; i < end; i++) visit(doc, i, []);

  return blocks;
}

const maxPairs = 4096;

// One similarity budget for the document, including nested table comparisons.
export function make() {
  let remaining = maxPairs;

  function changed(before: readonly Entry[], after: readonly Entry[]): Pair[] {
    const cost = before.length * after.length;

    if (!cost || cost > remaining) {
      return [
        ...Array.map(before, (entry) => Pair.deleted({ before: entry })),
        ...Array.map(after, (entry) => Pair.added({ after: entry })),
      ];
    }

    remaining -= cost;

    // A single paragraph or cell can be rewritten in place. Across containers
    // we need evidence from the content before calling a replacement a move.
    if (
      cost === 1 &&
      before[0]!.node.type === after[0]!.node.type &&
      sameContext(before[0]!, after[0]!)
    ) {
      return [Pair.matched({ before: before[0]!, after: after[0]! })];
    }

    const pairs: Pair[] = [];
    let left = 0;
    let right = 0;

    function unmatchedUntil(leftEnd: number, rightEnd: number) {
      for (const entry of before.slice(left, leftEnd)) pairs.push(Pair.deleted({ before: entry }));

      for (const entry of after.slice(right, rightEnd)) pairs.push(Pair.added({ after: entry }));
    }

    for (const pair of align(before, after)) {
      unmatchedUntil(pair.left, pair.right);
      pairs.push(Pair.matched({ before: before[pair.left]!, after: after[pair.right]! }));
      left = pair.left + 1;
      right = pair.right + 1;
    }

    unmatchedUntil(before.length, after.length);

    return pairs;
  }

  return function match(left: readonly Entry[], right: readonly Entry[]): Pair[] {
    // When only wrappers changed, the order already disambiguates repeated text.
    if (left.length === right.length && left.every((a, i) => exact(a, right[i]!))) {
      return Array.map(left, (before, i) => Pair.matched({ before, after: right[i]! }));
    }

    const runs = ranges(left, right, (a, b) => a.node.eq(b.node) && sameContext(a, b), exact);

    return Array.flatMap(runs, (run) => {
      const before = left.slice(run.left.start, run.left.end);

      if (!run.unchanged) return changed(before, right.slice(run.right.start, run.right.end));

      return Array.map(before, (entry, i) => {
        return Pair.matched({ before: entry, after: right[run.right.start + i]! });
      });
    });
  };
}

type Range = { start: number; end: number };

// Use the same bounded sequence comparison for whole blocks and for their contents.
// Only whole blocks can separate independent fallback ranges.
export function ranges<A>(
  left: readonly A[],
  right: readonly A[],
  equal: (a: A, b: A) => boolean,
  fallback?: (a: A, b: A) => boolean,
) {
  const result: { left: Range; right: Range; unchanged: boolean }[] = [];
  let i = 0;
  let j = 0;

  function emit(endLeft: number, endRight: number, unchanged: boolean) {
    if (i === endLeft && j === endRight) return;
    result.push({
      left: { start: i, end: endLeft },
      right: { start: j, end: endRight },
      unchanged,
    });
    i = endLeft;
    j = endRight;
  }

  // A paste costs at least the length difference. Leave room for nearby edits
  // without raising the search limit for two equally sized rewrites.
  const maxEditLength = Math.min(1024, Math.abs(left.length - right.length) + 128);
  let parts = diffArrays(left.slice(), right.slice(), { comparator: equal, maxEditLength });

  if (!parts && fallback) {
    parts = diffArrays(left.slice(), right.slice(), { comparator: fallback, maxEditLength });
  }

  if (!parts) {
    // A large paste can exhaust the edit limit even inside a single quote.
    const { prefix, suffix } = sharedEdges(left, right, fallback ?? equal);
    emit(prefix, prefix, true);
    emit(left.length - suffix, right.length - suffix, false);
    emit(left.length, right.length, true);

    return result;
  }

  let x = 0;
  let y = 0;

  for (const part of parts) {
    if (part.removed) x += part.value.length;
    else if (part.added) y += part.value.length;
    else {
      emit(x, y, false);
      x += part.value.length;
      y += part.value.length;
      emit(x, y, true);
    }
  }

  emit(left.length, right.length, false);

  return result;
}

function sharedEdges<A>(left: readonly A[], right: readonly A[], equal: (a: A, b: A) => boolean) {
  const size = Math.min(left.length, right.length);
  let prefix = 0;
  let suffix = 0;

  while (prefix < size && equal(left[prefix]!, right[prefix]!)) prefix++;

  while (suffix < size - prefix && equal(left.at(-1 - suffix)!, right.at(-1 - suffix)!)) suffix++;

  return { prefix, suffix };
}

function sameContext(a: Entry, b: Entry) {
  return samePath(a.path, b.path);
}

function samePath(left: Entry["path"], right: Entry["path"]) {
  return (
    left.length === right.length &&
    left.every((frame, i) => {
      const other = right[i]!;

      if (frame.headless !== other.headless) return false;

      if (frame.node.attrs.kind === "ordered" && other.node.attrs.kind === "ordered") {
        return frame.startOrder === other.startOrder;
      }

      return frame.node.sameMarkup(other.node);
    })
  );
}

function hasContent(node: Node) {
  return (
    node.textContent.trim().length > 0 ||
    node.content.content.some((child) => child.isInline && !child.isText)
  );
}

function exact(a: Entry, b: Entry) {
  return a.node.eq(b.node) && canPairIdentical(a, b);
}

function canPairIdentical(a: Entry, b: Entry) {
  if (hasContent(a.node) || sameContext(a, b)) return true;

  // Blank blocks can follow a quote change, never a change of list item.
  const listPath = (entry: Entry) => entry.path.filter((frame) => frame.node.type.name === "list");

  return samePath(listPath(a), listPath(b));
}

function describe(entry: Entry) {
  const node = entry.node;
  const text = node.textBetween(0, node.content.size, " ");

  return { entry, node, words: new Set(text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu)) };
}

type Candidate = ReturnType<typeof describe>;

// Dice similarity over distinct words. Only pairs with at least half the combined
// word count in common (counting both sides) can be aligned.
function score(a: Candidate, b: Candidate, samePosition: boolean) {
  const weight = contentScore(a, b);

  if (!weight) return 0;

  // Even the sum of all tie-breakers cannot outweigh one point of content similarity.
  const tie = sameContext(a.entry, b.entry) ? 1 + Number(samePosition) : 0;

  return weight * (2 * maxPairs + 1) + tie;
}

function contentScore(a: Candidate, b: Candidate) {
  if (a.node.type !== b.node.type) return 0;

  // A matching blank line must not outweigh an edited paragraph.
  if (a.node.eq(b.node)) {
    if (!canPairIdentical(a.entry, b.entry)) return 0;

    return hasContent(a.node) ? 100 * maxPairs + 1 : 1;
  }

  const total = a.words.size + b.words.size;

  if (total === 0) return 0;

  let common = 0;
  const [smaller, larger] = a.words.size <= b.words.size ? [a.words, b.words] : [b.words, a.words];

  for (const word of smaller) if (larger.has(word)) common++;

  // Use integer weights so that forward and backward sums agree exactly.
  const similarity = (2 * common) / total;

  return similarity >= 0.5 ? Math.round(100 * similarity) : 0;
}

type Indices = { readonly left: number; readonly right: number };

function align(before: readonly Entry[], after: readonly Entry[]): Indices[] {
  const left = Array.map(before, describe);
  const right = Array.map(after, describe);

  const scores = Array.map(left, (a, i) => {
    return Array.map(right, (b, j) => score(a, b, left.length === right.length && i === j));
  });

  const prefix = bestScores(scores);
  const suffix = bestScores(Array.map(Array.reverse(scores), Array.reverse));
  const best = prefix[left.length]![right.length]!;

  // Keep a pair only if every optimal alignment uses it.
  return Array.flatMap(scores, (weights, i) => {
    const head = prefix[i]!;
    const tail = suffix[left.length - i - 1]!;

    // If skipping this node can achieve the best score, its match is ambiguous.
    for (let j = 0; j <= right.length; j++) {
      if (head[j]! + tail[right.length - j]! === best) return [];
    }

    const matches = Array.flatMap(weights, (weight, j) => {
      const total = head[j]! + weight + tail[right.length - j - 1]!;

      return total === best ? [{ left: i, right: j }] : [];
    });

    return matches.length === 1 ? matches : [];
  });
}

// Weighted longest common subsequence. Each cell considers skipping either
// sibling or matching both, preserving their order on both sides.
function bestScores(scores: readonly (readonly number[])[]) {
  const width = scores[0]!.length;
  const rows = [new Float64Array(width + 1)];

  for (const weights of scores) {
    const previous = rows[rows.length - 1]!;
    const row = new Float64Array(width + 1);

    for (let j = 0; j < width; j++) {
      row[j + 1] = Math.max(row[j]!, previous[j + 1]!, previous[j]! + weights[j]!);
    }

    rows.push(row);
  }

  return rows;
}

export * as BlockAlignment from "./diff-align.internal";
