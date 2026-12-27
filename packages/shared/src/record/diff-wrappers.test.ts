import { Array } from "effect";
import type { ProseMirrorNode as Node } from "prosekit/pm/model";
import { describe, expect, it } from "vite-plus/test";
import { RECORD_SCHEMA as schema } from "../prosemirror/app-schema";
import { RecordDiffEngine } from "./diff";

const doc = (...nodes: Node[]) => schema.node("doc", null, nodes);

const quote = (...nodes: Node[]) => schema.node("blockquote", null, nodes);

const list = (...nodes: Node[]) => schema.node("list", null, nodes);

const p = (value: string) => schema.node("paragraph", null, schema.text(value));

const { Structure } = RecordDiffEngine;

function structures(before: Node, after: Node) {
  return Array.flatMap(RecordDiffEngine.diffDocs(before, after).segments, (segment) => {
    if (!RecordDiffEngine.makeBodyDiffSegment.$is("inline")(segment)) return [];

    return Array.flatMap(segment.attributes, ({ attribute }) => {
      return RecordDiffEngine.BlockAttribute.$is("structure")(attribute) ? [attribute.change] : [];
    });
  });
}

function expectSnapshots(before: Node, after: Node) {
  expect(RecordDiffEngine.diffDocs(before, after).segments).toEqual([
    RecordDiffEngine.makeBodyDiffSegment.stacked({ beforeDoc: before, afterDoc: after }),
  ]);
}

describe("WrapperDiff", () => {
  it.each([1, 2, 3, 6])(
    "indents a subtree %i levels, marking only the item that moved",
    (levels) => {
      const child = list(p("Herbs"), list(p("Rosemary")));
      const before = doc(list(p("Garden")), child);
      let nested = child;

      for (let i = 1; i < levels; i++) nested = list(nested);
      const after = doc(list(p("Garden"), nested));
      expect(structures(before, after)).toEqual([Structure.indented({ levels })]);
      expect(structures(after, before)).toEqual([Structure.outdented({ levels })]);
    },
  );

  it("counts additional spacer lists under the same parent", () => {
    const child = list(p("Rosemary"));
    const before = doc(list(p("Herbs"), child));
    const after = doc(list(p("Herbs"), list(list(child))));
    expect(structures(before, after)).toEqual([Structure.indented({ levels: 2 })]);
  });

  it("detects a change of parent at the same depth", () => {
    const child = list(p("Rosemary"));
    const before = doc(list(p("Garden"), child));
    const after = doc(list(p("Garden")), list(p("Kitchen"), child));
    expect(structures(before, after)).toEqual([Structure.moved()]);
  });

  it("keeps a sibling reorder visible when the order prevents matching both", () => {
    const a = list(p("A"));
    const b = list(p("B"));
    const before = doc(list(p("Garden"), a, b));
    const after = doc(list(p("Garden"), b, a));
    const [root] = RecordDiffEngine.diffDocs(before, after).segments;

    if (!root || !RecordDiffEngine.makeBodyDiffSegment.$is("inline")(root)) {
      throw new Error("Missing list change");
    }

    expect(root.blocks.map((block) => block.kind).sort()).toEqual(["added", "deleted"]);
  });

  it("reports a quote moving inside a list item", () => {
    const before = doc(quote(list(p("A"))));
    const after = doc(list(quote(p("A"))));
    expect(structures(before, after)).toEqual([Structure.moved()]);
  });

  it("wraps or unwraps the whole quote once, including nested items", () => {
    const blocks = [p("Water the garden"), list(p("Herbs"), list(p("Rosemary"))), p("Done")];
    const before = doc(...blocks);
    const after = doc(quote(...blocks));
    expect(structures(before, after)).toEqual([Structure.wrapped()]);
    expect(structures(after, before)).toEqual(
      Array.makeBy(3, (i) => Structure.unwrapped({ kind: "quote", first: i === 0 })),
    );
  });

  it("preserves a partial unwrap and a quote boundary between adjacent paragraphs", () => {
    const a = p("First");
    const b = p("Second");
    const together = doc(quote(a, b));
    const apart = doc(quote(a), quote(b));
    expectSnapshots(together, apart);
    expectSnapshots(apart, together);
    expectSnapshots(doc(quote(a), b), together);
    expect(structures(together, doc(quote(a), b))).toEqual([
      Structure.unwrapped({ kind: "quote", first: true }),
    ]);
  });

  it("keeps snapshots of a continuation moved from its parent to an existing nested item", () => {
    const before = doc(list(p("Alpha"), list(p("Bravo")), p("Carol")));
    const after = doc(list(p("Alpha"), list(p("Bravo"), p("Carol"))));
    expectSnapshots(before, after);
  });

  it("only adds the new paragraph when replacing a list with a longer quote", () => {
    const before = doc(list(p("Alpha"), p("Bravo")));
    const after = doc(quote(p("Alpha"), p("Bravo"), p("Carol")));
    const [review] = RecordDiffEngine.diffDocs(before, after).segments;

    if (!review || !RecordDiffEngine.makeBodyDiffSegment.$is("inline")(review)) {
      throw new Error("Missing quote");
    }

    expect(review.doc.eq(after)).toBe(true);
    expect(review.blocks.map((block) => review.doc.nodeAt(block.from)?.textContent)).toEqual([
      "Carol",
    ]);
  });

  it("distinguishes one multi-paragraph item from two bullets", () => {
    const before = doc(list(p("A"), p("B")));
    const after = doc(list(p("A")), list(p("B")));
    expectSnapshots(before, after);
    expectSnapshots(after, before);
  });
});
