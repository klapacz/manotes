import { Array } from "effect";
import type { ProseMirrorNode as Node } from "prosekit/pm/model";
import { describe, expect, it } from "vite-plus/test";
import { EditDocument } from "../edit-document";
import { RECORD_SCHEMA as schema } from "../prosemirror/app-schema";
import { StructuralDiff } from "./diff-structure.internal";
import { WrapperDiff } from "./diff-wrappers.internal";
import { BlockAlignment } from "./diff-align.internal";

const { Change } = StructuralDiff;

function diff({ before, after }: { before: Node; after: Node }) {
  const changes = WrapperDiff.diff(
    StructuralDiff.make(),
    BlockAlignment.entries(before),
    BlockAlignment.entries(after),
  );

  if (!changes) throw new Error("Expected an inline comparison");

  return changes;
}

describe("StructuralDiff", () => {
  it("keeps an agent's word replacement separate from an adjacent append", () => {
    const before = doc(p("Buy two clay pots and one bag of soil."));

    const after = EditDocument.apply(before, [
      { kind: "body.replace", text: "two", with: "three" },
      { kind: "body.append", markdown: "Check the soil every morning before watering." },
    ]);

    const changes = diff({ before, after });
    expect(tags(changes)).toEqual(["modified", "added"]);
    expect(words(changes[0]!)).toEqual([["two", "three"]]);
  });

  it("aligns edits on both sides of an insertion, in either direction", () => {
    const before = doc(p("Buy two clay pots"), p("Water every morning"));
    const after = doc(p("Buy three clay pots"), p("Use gloves"), p("Water every evening"));

    const changes = diff({ before, after });
    expect(tags(changes)).toEqual(["modified", "added", "modified"]);
    expect(words(changes[2]!)).toEqual([["morning", "evening"]]);
    expect(tags(diff({ before: after, after: before }))).toEqual([
      "modified",
      "deleted",
      "modified",
    ]);
  });

  it("separates a checkbox toggle from an edit to the task text", () => {
    const task = (checked: boolean, text: string) => {
      return schema.node("list", { kind: "task", checked }, [p(text)]);
    };

    const before = doc(task(false, "Return library books"));
    const after = doc(task(false, "Collect parcels"), task(true, "Return borrowed books"));

    const changes = diff({ before, after });
    expect(tags(changes)).toEqual(["added", "modified"]);
    const item = modified(changes[1]!);
    expect(item.attrs).toEqual([{ key: "checked", before: false, after: true }]);
    expect(words(item.children[0]!)).toEqual([["library", "borrowed"]]);
  });

  it("reports a heading level change even with identical content", () => {
    const heading = (level: number) => schema.node("heading", { level }, schema.text("Reading"));
    const changes = diff({ before: doc(heading(2)), after: doc(heading(1)) });
    const title = modified(changes[0]!);
    expect(title.attrs).toEqual([{ key: "level", before: 2, after: 1 }]);
    expect(title.inline).toEqual([]);
  });

  it("finds the edited cell inside a table that also gained a row", () => {
    const before = table(["Basil", "Water every week"], ["Thyme", "Twice a week"]);

    const after = table(
      ["Basil", "Water every day"],
      ["Sage", "Rarely"],
      ["Thyme", "Twice a week"],
    );

    const rows = modified(diff({ before, after })[0]!).children;
    expect(tags(rows)).toEqual(["modified", "added", "unchanged"]);
    const cells = modified(rows[0]!).children;
    expect(tags(cells)).toEqual(["unchanged", "modified"]);
    expect(words(modified(cells[1]!).children[0]!)).toEqual([["week", "day"]]);
  });

  it("retains marks and changed inline atom targets in the ranges", () => {
    const link = (id: string) => schema.node("backlink", { id });
    const before = doc(schema.node("paragraph", null, [schema.text("Read "), link("old")]));

    const after = doc(
      schema.node("paragraph", null, [
        schema.text("Read", [schema.mark("bold")]),
        schema.text(" "),
        link("new"),
      ]),
    );

    const change = modified(diff({ before, after })[0]!);
    expect(change.inline[0]?.fromA).toBe(0);
    expect(change.inline.at(-1)?.toB).toBe(6);
    expect(change.after.lastChild?.attrs.id).toBe("new");
  });

  it("does not guess between equally plausible paragraphs, preserving a separate clear edit", () => {
    const before = doc(p("Buy two clay pots"), p("Return library books"));

    const after = doc(
      p("Buy three clay pots"),
      p("Buy four clay pots"),
      p("Return borrowed books"),
    );

    expect(tags(diff({ before, after }))).toEqual(["deleted", "added", "added", "modified"]);
    expect(tags(diff({ before: after, after: before }))).toEqual([
      "deleted",
      "deleted",
      "added",
      "modified",
    ]);
  });

  it("prefers an unchanged anchor over pairing by position", () => {
    const anchor = p("Buy two clay pots");
    const before = doc(p("Buy two glass pots"), anchor);
    const after = doc(anchor, p("Buy four clay pots"));
    expect(tags(diff({ before, after }))).toEqual(["deleted", "unchanged", "added"]);
  });

  it("preserves both orders when siblings move, repeat, or change type", () => {
    const a = p("Alpha");
    const b = p("Beta");
    const c = schema.node("heading", { level: 2 }, schema.text("Alpha"));
    const docs = [doc(a, b), doc(b, a), doc(a, a, b), doc(b, b, a), doc(c, b), doc(b)];

    for (const before of docs) {
      for (const after of docs) {
        const changes = diff({ before, after });

        const left = Array.flatMap(changes, (change) => {
          return Change.$match(change, {
            unchanged: ({ node }) => [node],
            deleted: ({ before }) => [before],
            added: () => [],
            modified: ({ before }) => [before],
          });
        });

        const right = Array.flatMap(changes, (change) => {
          return Change.$match(change, {
            unchanged: ({ node }) => [node],
            deleted: () => [],
            added: ({ after }) => [after],
            modified: ({ after }) => [after],
          });
        });

        expect(doc(...left).eq(before)).toBe(true);
        expect(doc(...right).eq(after)).toBe(true);
      }
    }
  });

  it("keeps distant edits separate without spending the budget on the unchanged middle", () => {
    const middle = Array.makeBy(200, (i) => p(`Record ${i}`));
    const before = doc(p("Check soil"), ...middle, p("Water at noon"));
    const after = doc(p("Check water"), ...middle, p("Water at night"));
    const changes = diff({ before, after });
    expect(words(changes[0]!)).toEqual([["soil", "water"]]);
    expect(changes.slice(1, -1).every(Change.$is("unchanged"))).toBe(true);
    expect(words(changes[201]!)).toEqual([["noon", "night"]]);
  });

  it("bounds matching work without discarding changes", () => {
    const left = Array.makeBy(100, (i) => p(`Buy two pots for room ${i}`));
    const right = Array.makeBy(100, (i) => p(`Buy three pots for room ${i}`));
    const changes = diff({ before: doc(...left), after: doc(...right) });
    expect(changes).toHaveLength(200);
    expect(changes.slice(0, 100).every(Change.$is("deleted"))).toBe(true);
    expect(changes.slice(100).every(Change.$is("added"))).toBe(true);
  });
});

function doc(...nodes: Node[]) {
  return schema.node("doc", null, nodes);
}

function p(text: string) {
  return schema.node("paragraph", null, schema.text(text));
}

function table(...rows: string[][]) {
  return doc(
    schema.node(
      "table",
      null,
      rows.map((row) => {
        return schema.node(
          "tableRow",
          null,
          row.map((text) => schema.node("tableCell", null, [p(text)])),
        );
      }),
    ),
  );
}

function tags(changes: readonly StructuralDiff.Change[]) {
  return changes.map((change) => change._tag);
}

function modified(change: StructuralDiff.Change) {
  if (!Change.$is("modified")(change)) throw new Error(`Expected modified, got ${change._tag}`);

  return change;
}

function words(change: StructuralDiff.Change) {
  const { before, after, inline } = modified(change);

  return inline.map((range) => {
    return [before.textBetween(range.fromA, range.toA), after.textBetween(range.fromB, range.toB)];
  });
}
