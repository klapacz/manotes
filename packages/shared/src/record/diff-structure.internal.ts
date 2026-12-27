import { BlockAlignment } from "./diff-align.internal";
import { Array, Data, Equal } from "effect";
import {
  ChangeSet,
  simplifyChanges,
  type Change as InlineChange,
  type TokenEncoder,
} from "prosemirror-changeset";
import { Mark, type ProseMirrorNode as Node } from "prosekit/pm/model";
import { StepMap } from "prosekit/pm/transform";

export type AttrChange = {
  readonly key: string;
  readonly before: unknown;
  readonly after: unknown;
};

export type Structure = Data.TaggedEnum<{
  wrapped: {};
  unwrapped: { readonly kind: "quote" | "list"; readonly first: boolean };
  indented: { readonly levels: number };
  outdented: { readonly levels: number };
  moved: {};
}>;

export const Structure = Data.taggedEnum<Structure>();

export type Change = Data.TaggedEnum<{
  unchanged: { node: Node };
  deleted: { before: Node };
  added: { after: Node };
  modified: {
    before: Node;
    after: Node;
    attrs: readonly AttrChange[];
    structure?: Structure;
    children: readonly Change[];
    /** Positions relative to each textblock's content, including marks and inline atoms. */
    inline: readonly InlineChange<unknown>[];
  };
}>;

export const Change = Data.taggedEnum<Change>();

export function make() {
  const align = BlockAlignment.make();

  function compare(before: Node, after: Node, structure?: Structure): Change {
    if (!structure && before.eq(after)) return Change.unchanged({ node: before });

    return Change.modified({
      before,
      after,
      structure,
      attrs: changedAttrs(before, after),
      children: before.isTextblock ? [] : children(before, after),
      inline: before.isTextblock ? inlineChanges(before, after) : [],
    });
  }

  function children(before: Node, after: Node): Change[] {
    const left = before.content.content;
    const right = after.content.content;

    // Once rows match, column position identifies a cell even when all its text changed.
    if (
      before.type.name === "tableRow" &&
      left.length === right.length &&
      left.every((cell, i) => cell.type === right[i]!.type)
    ) {
      return Array.map(left, (cell, i) => compare(cell, right[i]!));
    }

    const pairs = align(
      Array.map(left, BlockAlignment.single),
      Array.map(right, BlockAlignment.single),
    );

    return Array.map(pairs, (pair) => {
      return BlockAlignment.Pair.$match(pair, {
        added: ({ after }) => Change.added({ after: after.node }),
        deleted: ({ before }) => Change.deleted({ before: before.node }),
        matched: ({ before, after }) => compare(before.node, after.node),
      });
    });
  }

  return { align, compare };
}

export function changedAttrs(before: Node, after: Node): AttrChange[] {
  const keys = Object.keys(before.attrs);

  return Array.flatMap(keys, (key) => {
    const a: unknown = before.attrs[key];
    const b: unknown = after.attrs[key];

    return Equal.equals(a, b) ? [] : [{ key, before: a, after: b }];
  });
}

function inlineChanges(before: Node, after: Node) {
  if (before.content.eq(after.content)) return [];

  const replace = new StepMap([0, before.content.size, after.content.size]);
  const changes = ChangeSet.create(before, undefined, richEncoder).addSteps(after, [replace], null);

  return simplifyChanges(changes.changes, after);
}

type DiffToken = Data.TaggedEnum<{
  char: { readonly char: number; readonly marks: readonly Mark[] };
  nodeStart: { readonly node: Node };
  nodeEnd: { readonly type: Node["type"] };
}>;

const makeDiffToken = Data.taggedEnum<DiffToken>();

/**
 * Rich ProseMirror token encoder that compares characters with marks + mark attrs,
 * node types with deeply compared node attrs + node marks, and distinct closing tokens.
 */
const richEncoder: TokenEncoder<DiffToken> = {
  encodeCharacter(char: number, marks: readonly Mark[]) {
    return makeDiffToken.char({ char, marks });
  },
  encodeNodeStart(node: Node) {
    return makeDiffToken.nodeStart({ node });
  },
  encodeNodeEnd(node: Node) {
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

export * as StructuralDiff from "./diff-structure.internal";
