import { Array } from "effect";
import type { ProseMirrorNode as Node } from "prosekit/pm/model";
import { describe, expect, it } from "vite-plus/test";
import { RECORD_SCHEMA as schema } from "../prosemirror/app-schema";
import { BlockAlignment } from "./diff-align.internal";

const doc = (...nodes: Node[]) => schema.node("doc", null, nodes);

const quote = (...nodes: Node[]) => schema.node("blockquote", null, nodes);

const list = (...nodes: Node[]) => schema.node("list", null, nodes);

const p = (value: string) => schema.node("paragraph", null, value ? schema.text(value) : undefined);

function match(before: Node, after: Node) {
  return BlockAlignment.make()(BlockAlignment.entries(before), BlockAlignment.entries(after));
}

describe("BlockAlignment", () => {
  it("keeps spacer lists in the path without inventing a paragraph", () => {
    const before = doc(list(p("Garden")), list(p("Water basil")));
    const after = doc(list(p("Garden"), list(list(p("Water basil tomorrow")))));
    const pairs = match(before, after);
    expect(pairs.map((pair) => pair._tag)).toEqual(["matched", "matched"]);
    const item = pairs[1]!;

    if (!BlockAlignment.Pair.$is("matched")(item)) throw new Error("Missing match");
    expect(item.after.path.map((frame) => frame.headless)).toEqual([false, true, false]);
  });

  it("distinguishes separate quotes even when the editor reuses a node", () => {
    const same = quote(p("Yes"));
    const [a, b] = BlockAlignment.entries(doc(same, same));
    expect(a!.path[0]).not.toBe(b!.path[0]);
    expect(match(doc(same, p("Yes")), doc(p("Yes"))).map((pair) => pair._tag)).toEqual([
      "deleted",
      "matched",
    ]);
    expect(match(doc(p("Yes"), p("Yes")), doc(same, p("Yes"))).map((pair) => pair._tag)).toEqual([
      "matched",
      "matched",
    ]);
  });

  it("does not infer movement from blank lines or unrelated replacements", () => {
    expect(match(doc(quote(p(""))), doc(list(p("")))).map((pair) => pair._tag)).toEqual([
      "deleted",
      "added",
    ]);

    for (const [a, b] of [
      ["", ""],
      ["Return library books", "Buy rosemary"],
    ] as const) {
      expect(match(doc(p(a)), doc(list(p(b)))).map((pair) => pair._tag)).toEqual([
        "deleted",
        "added",
      ]);
    }
  });

  it("preserves both ends of a quote around a large paste", () => {
    const old = Array.makeBy(100, (i) => p("Chapter " + i));
    const paste = Array.makeBy(129, (i) => p("New " + i));
    const after = doc(quote(...old.slice(0, 50), ...paste, ...old.slice(50)));
    const pairs = match(doc(quote(...old)), after);
    expect(pairs.filter(BlockAlignment.Pair.$is("matched"))).toHaveLength(100);
    expect(pairs.filter(BlockAlignment.Pair.$is("added"))).toHaveLength(129);
  });

  it("keeps a large quote together even with an edit", () => {
    const paragraphs = Array.makeBy(200, (i) => p("Read chapter " + i));
    const updated = paragraphs.with(150, p("Read chapter 150 again"));
    const pairs = match(doc(...paragraphs), doc(quote(...updated)));
    expect(pairs).toHaveLength(200);
    expect(pairs.every(BlockAlignment.Pair.$is("matched"))).toBe(true);
  });
});
