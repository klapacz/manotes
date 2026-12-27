import * as Model from "@manotes/model";
import type { ProseMirrorNode } from "prosekit/pm/model";
import { describe, expect, it } from "vite-plus/test";
import { EditDocument } from "../edit-document";
import { MdParse } from "../prosemirror/md/parse";
import { RECORD_SCHEMA } from "../prosemirror/app-schema";
import {
  makeBodyDiffSegment,
  type BodyDiffSegment,
  RecordDiffEngine,
  type RecordSnapshot,
  type RecordSnapshotAttrs,
} from "./diff";

const schema = RECORD_SCHEMA;

function makeDoc(...blocks: ProseMirrorNode[]) {
  return schema.node("doc", null, blocks);
}

function p(...content: ProseMirrorNode[]) {
  return schema.node("paragraph", null, content.length > 0 ? content : undefined);
}

function text(value: string, marks: readonly ReturnType<typeof schema.mark>[] = []) {
  return schema.text(value, marks);
}

function emptyAttrs(overrides: Partial<RecordSnapshotAttrs> = {}): RecordSnapshotAttrs {
  return {
    tag: "note",
    props: [],
    prop_type: null,
    prop_default: null,
    prop_targets: null,
    owned_type: null,
    owned_parent: null,
    rule_storage: null,
    rule_targets: null,
    rule_expects: [],
    preset_filter: null,
    preset_default: false,
    ...overrides,
  };
}

function makeSnapshot(
  doc: ProseMirrorNode,
  opts: { date?: string | null; attrs?: Partial<RecordSnapshotAttrs> } = {},
): RecordSnapshot {
  return {
    doc,
    date: opts.date ?? "2026-11-27",
    attrs: emptyAttrs(opts.attrs),
  };
}

function inline(segment: BodyDiffSegment) {
  if (!makeBodyDiffSegment.$is("inline")(segment)) {
    throw new Error(`Expected inline, got ${segment._tag}`);
  }

  return segment;
}

describe("RecordDiffEngine.diffDocs", () => {
  it("returns no changes for identical documents", () => {
    const doc = makeDoc(p(text("Hello world")));
    const diff = RecordDiffEngine.diffDocs(doc, doc);

    expect(diff.hasChanges).toBe(false);
    expect(diff.segments).toEqual([]);
  });

  it("diffs inline text insertions, deletions, and replacements", () => {
    const before = makeDoc(p(text("The quick brown fox")));
    const after = makeDoc(p(text("The fast brown dog")));

    const diff = RecordDiffEngine.diffDocs(before, after);

    expect(diff.hasChanges).toBe(true);
    expect(diff.segments).toHaveLength(1);
    const seg = diff.segments[0]!;
    expect(makeBodyDiffSegment.$is("inline")(seg)).toBe(true);

    if (!makeBodyDiffSegment.$is("inline")(seg)) return;

    expect(seg.deletions.map((d) => d.content.textBetween(0, d.content.size))).toEqual([
      "quick",
      "fox",
    ]);
    expect(seg.insertions).toHaveLength(2);
  });

  it("matches adjacent edited paragraphs for inline diffs", () => {
    const before = makeDoc(p(text("First alpha line")), p(text("Second beta line")));
    const after = makeDoc(p(text("First gamma line")), p(text("Second delta line")));

    const diff = RecordDiffEngine.diffDocs(before, after);

    expect(diff.hasChanges).toBe(true);
    expect(diff.segments).toHaveLength(1);
    const review = inline(diff.segments[0]!);
    expect(review.doc.eq(after)).toBe(true);
    expect(review.insertions.map((range) => review.doc.textBetween(range.from, range.to))).toEqual([
      "gamma",
      "delta",
    ]);
  });

  it("detects mark and link href changes via richEncoder", () => {
    const linkA = schema.marks.link!.create({ href: "https://example.com/a" });
    const linkB = schema.marks.link!.create({ href: "https://example.com/b" });
    const bold = schema.marks.bold!.create();

    const before = makeDoc(
      p(text("hello "), text("world"), text(" and check out "), text("docs", [linkA])),
    );

    const after = makeDoc(
      p(text("hello "), text("world", [bold]), text(" and check out "), text("docs", [linkB])),
    );

    const diff = RecordDiffEngine.diffDocs(before, after);
    expect(diff.hasChanges).toBe(true);
    expect(diff.segments).toHaveLength(1);
    const seg = diff.segments[0]!;
    expect(makeBodyDiffSegment.$is("inline")(seg)).toBe(true);

    if (!makeBodyDiffSegment.$is("inline")(seg)) return;

    expect(seg.insertions.length).toBeGreaterThanOrEqual(2);
    expect(seg.deletions.length).toBeGreaterThanOrEqual(2);
    expect(seg.deletions[1]!.content.firstChild?.marks[0]?.attrs).toEqual({
      href: "https://example.com/a",
    });
  });

  it("tracks inline backlink additions, deletions, and target id changes", () => {
    const idA = Model.RecordId.make("rec-a");
    const idB = Model.RecordId.make("rec-b");
    const blA = schema.node("backlink", { id: idA });
    const blB = schema.node("backlink", { id: idB });

    const before = makeDoc(p(text("See "), blA));
    const after = makeDoc(p(text("See "), blB));

    const diff = RecordDiffEngine.diffDocs(before, after);
    expect(diff.hasChanges).toBe(true);
    expect(diff.deletedBacklinkIds).toEqual([idA]);
    expect(diff.segments).toHaveLength(1);
    const seg = diff.segments[0]!;
    expect(makeBodyDiffSegment.$is("inline")(seg)).toBe(true);

    if (!makeBodyDiffSegment.$is("inline")(seg)) return;

    expect(seg.deletions).toHaveLength(1);
    expect(seg.deletions[0]!.pos).toBe(5);
    expect(seg.deletions[0]!.content.firstChild?.eq(blA)).toBe(true);
    expect(seg.insertions).toEqual([{ kind: "node", from: 5, to: 6 }]);
  });

  it("describes heading and code language changes without repeating the body", () => {
    const h2 = makeDoc(schema.node("heading", { level: 2 }, text("Title")));
    const h1 = makeDoc(schema.node("heading", { level: 1 }, text("Title")));
    const headingDiff = RecordDiffEngine.diffDocs(h2, h1);
    const heading = inline(headingDiff.segments[0]!);
    expect(heading.attributes.map((item) => item.attribute)).toEqual([
      RecordDiffEngine.BlockAttribute.level({ before: 2, after: 1 }),
    ]);
    expect(heading.doc.eq(h1)).toBe(true);
    expect(heading.insertions).toEqual([]);
    expect(heading.deletions).toEqual([]);

    const codePlain = makeDoc(schema.node("codeBlock", { language: "" }, text("const x = 1")));
    const codeTs = makeDoc(schema.node("codeBlock", { language: "ts" }, text("const x = 1")));
    const codeDiff = RecordDiffEngine.diffDocs(codePlain, codeTs);
    expect(inline(codeDiff.segments[0]!).attributes.map((item) => item.attribute)).toEqual([
      RecordDiffEngine.BlockAttribute.language({ before: "", after: "ts" }),
    ]);
  });

  it("shows a checkbox toggle and the edited words together", () => {
    const taskUnchecked = makeDoc(
      schema.node("list", { kind: "task", checked: false, collapsed: false }, [p(text("Ship v0"))]),
    );

    const taskChecked = makeDoc(
      schema.node("list", { kind: "task", checked: true, collapsed: false }, [p(text("Ship v1"))]),
    );

    const diff = RecordDiffEngine.diffDocs(taskUnchecked, taskChecked);
    const task = inline(diff.segments[0]!);
    expect(task.attributes.map((item) => item.attribute)).toEqual([
      RecordDiffEngine.BlockAttribute.listMarker({ before: "unchecked", after: "checked" }),
    ]);
    const added = task.insertions[0]!;
    expect(task.doc.textBetween(added.from, added.to)).toBe("1");
    expect(task.deletions[0]?.content.firstChild?.text).toBe("0");
    expect(task.deletions[0]?.pos).toBe(added.from);
  });

  it.each([false, true])("shows a bullet converting to a task and back (checked %s)", (checked) => {
    const content = p(text("Return library books"));
    const bullet = makeDoc(schema.node("list", { kind: "toggle" }, content));
    const task = makeDoc(schema.node("list", { kind: "task", checked }, content));
    const marker = checked ? "checked" : "unchecked";
    const forward = RecordDiffEngine.diffDocs(bullet, task);
    const reverse = RecordDiffEngine.diffDocs(task, bullet);

    expect(inline(forward.segments[0]!).attributes.map((item) => item.attribute)).toEqual([
      RecordDiffEngine.BlockAttribute.listMarker({ before: "bullet", after: marker }),
    ]);
    expect(inline(reverse.segments[0]!).attributes.map((item) => item.attribute)).toEqual([
      RecordDiffEngine.BlockAttribute.listMarker({ before: marker, after: "bullet" }),
    ]);
  });

  it("keeps a converted marker, two Tab presses and a word edit in one review tree", () => {
    const title = p(text("New Note and testing what happens when converting things"));
    const body = "This is first top level";
    const list = (...children: ProseMirrorNode[]) => schema.node("list", null, children);
    const before = makeDoc(list(title), list(p(text(body))));
    const nested = list(p(text(body + ", and then nested")));
    const after = makeDoc(schema.node("list", { kind: "task" }, [title, list(nested)]));
    const diff = RecordDiffEngine.diffDocs(before, after);
    expect(diff.segments).toHaveLength(1);
    const review = inline(diff.segments[0]!);
    expect(review.doc.eq(after)).toBe(true);
    expect(review.blocks).toEqual([]);
    expect(review.deletions).toEqual([]);
    expect(review.insertions.map(({ from, to }) => review.doc.textBetween(from, to))).toEqual([
      ", and then nested",
    ]);

    const movement = review.attributes.find(({ attribute }) => {
      return RecordDiffEngine.BlockAttribute.$is("structure")(attribute);
    });

    expect(movement?.attribute).toEqual(
      RecordDiffEngine.BlockAttribute.structure({
        change: RecordDiffEngine.Structure.indented({ levels: 2 }),
      }),
    );
    expect(review.doc.nodeAt(movement!.from)?.eq(nested)).toBe(true);
    expect(movement!.to - movement!.from).toBe(nested.nodeSize);
    const marker = review.attributes.find(({ from }) => from === 0);
    expect(marker?.attribute).toEqual(
      RecordDiffEngine.BlockAttribute.listMarker({ before: "bullet", after: "unchecked" }),
    );
    const reverse = RecordDiffEngine.diffDocs(after, before);
    const item = inline(reverse.segments.at(-1)!);
    expect(item.attributes.at(-1)?.attribute).toEqual(
      RecordDiffEngine.BlockAttribute.structure({
        change: RecordDiffEngine.Structure.outdented({ levels: 2 }),
      }),
    );
    expect(item.deletions[0]?.content.firstChild?.text).toBe(", and then nested");
  });

  it("marks the quote once when unwrapping two paragraphs and editing a word", () => {
    const end = p(text("Water daily"));
    const before = makeDoc(schema.node("blockquote", null, [p(text("Buy two pots")), end]));
    const after = makeDoc(p(text("Buy three pots")), end);
    const diff = RecordDiffEngine.diffDocs(before, after);
    expect(diff.segments).toHaveLength(1);
    const review = inline(diff.segments[0]!);
    expect(review.doc.eq(after)).toBe(true);
    expect(review.attributes).toEqual(
      [0, 1].map((index) => ({
        from: index === 0 ? 0 : after.child(0).nodeSize,
        to: index === 0 ? after.child(0).nodeSize : after.content.size,
        attribute: RecordDiffEngine.BlockAttribute.structure({
          change: RecordDiffEngine.Structure.unwrapped({ kind: "quote", first: index === 0 }),
        }),
      })),
    );
    expect(review.blocks).toEqual([]);
    expect(review.deletions[0]?.content.firstChild?.text).toBe("two");
    const [range] = review.insertions;
    expect(review.doc.textBetween(range!.from, range!.to)).toBe("three");
  });

  it("preserves inline edits around a paragraph deleted during unquoting", () => {
    const deleted = p(text("Old instructions"));
    const end = p(text("Water daily"));

    const before = makeDoc(
      schema.node("blockquote", null, [p(text("Buy two pots")), deleted, end]),
    );

    const after = makeDoc(p(text("Buy three pots")), end);
    const { segments } = RecordDiffEngine.diffDocs(before, after);
    expect(segments).toHaveLength(3);
    const first = inline(segments[0]!);
    expect(first.deletions[0]?.content.firstChild?.text).toBe("two");
    expect(segments[1]).toEqual(makeBodyDiffSegment.deleted({ beforeDoc: makeDoc(deleted) }));
    expect(inline(segments[2]!).doc.eq(makeDoc(end))).toBe(true);
  });

  it("preserves both snapshots when quoting a changed stream", () => {
    const ref = (sort: string) => p(schema.node("streamRef", { filter: [], sort, view: "full" }));
    const before = makeDoc(ref("date"));
    const after = makeDoc(schema.node("blockquote", null, ref("updated")));
    expect(RecordDiffEngine.diffDocs(before, after).segments).toEqual([
      makeBodyDiffSegment.stacked({ beforeDoc: before, afterDoc: after }),
    ]);
  });

  it.each([
    ["- Project\n- [x] Ship Friday", "1. Project\n   - [ ] Ship Monday"],
    ["1. Project\n   - [ ] Ship Monday", "- Project\n- [x] Ship Friday"],
    ["Alpha\n\nBravo\n\nCharlie", "> Alpha\n>\n> Charlie"],
  ])("keeps the complete affected range between unchanged blocks for %s", (a, b) => {
    const start = p(text("Start"));
    const end = p(text("End"));
    const pad = (doc: ProseMirrorNode) => makeDoc(start, ...doc.content.content, end);
    const before = MdParse.parse(a);
    const after = MdParse.parse(b);

    const result = RecordDiffEngine.diffDocs(pad(before), pad(after));
    expect(result.segments).toEqual([
      makeBodyDiffSegment.unchanged({ doc: makeDoc(start) }),
      makeBodyDiffSegment.stacked({ beforeDoc: before, afterDoc: after }),
      makeBodyDiffSegment.unchanged({ doc: makeDoc(end) }),
    ]);
  });

  it("keeps the other 99 items in place when the first moves to the end", () => {
    const items = Array.from({ length: 100 }, (_, i) => {
      return schema.node("list", null, p(text("Task " + i)));
    });

    const before = makeDoc(...items);
    const after = makeDoc(...items.slice(1), items[0]!);
    const result = RecordDiffEngine.diffDocs(before, after);
    const moved = makeDoc(items[0]!);
    expect(result.segments[0]).toEqual(makeBodyDiffSegment.deleted({ beforeDoc: moved }));
    expect(result.segments.at(-1)).toEqual(makeBodyDiffSegment.added({ afterDoc: moved }));
    expect(result.segments).toContainEqual(makeBodyDiffSegment.unchangedSummary({ count: 97 }));
  });

  it("keeps all paragraphs visible when a quote is removed", () => {
    const blocks = ["Alpha", "Bravo", "Charlie", "Delta"].map((label) => p(text(label)));
    const before = makeDoc(schema.node("blockquote", null, blocks));
    const result = RecordDiffEngine.diffDocs(before, makeDoc(...blocks));
    expect(result.segments).toHaveLength(1);
    const review = inline(result.segments[0]!);
    expect(review.doc.eq(makeDoc(...blocks))).toBe(true);
    expect(review.attributes).toHaveLength(blocks.length);
  });

  it("marks each unquoted stretch without tinting the surviving middle quote", () => {
    const [a, b, c] = [p(text("First")), p(text("Still quoted")), p(text("Last"))] as const;
    const before = makeDoc(schema.node("blockquote", null, [a, b, c]));
    const middle = schema.node("blockquote", null, [b]);
    const after = makeDoc(a, middle, c);
    const { segments } = RecordDiffEngine.diffDocs(before, after);
    expect(segments[1]).toEqual(makeBodyDiffSegment.unchanged({ doc: makeDoc(middle) }));

    for (const index of [0, 2]) {
      const review = inline(segments[index]!);
      expect(review.attributes[0]?.attribute).toEqual(
        RecordDiffEngine.BlockAttribute.structure({
          change: RecordDiffEngine.Structure.unwrapped({ kind: "quote", first: true }),
        }),
      );
    }
  });

  it("prioritizes the word edit when a blank line moves during unquoting", () => {
    const intro = p(text("Intro"));

    const before = makeDoc(
      schema.node("blockquote", null, [intro, p(), p(text("Buy two clay pots"))]),
    );

    const after = makeDoc(intro, p(text("Buy three clay pots")), p());
    const { segments } = RecordDiffEngine.diffDocs(before, after);
    expect(segments.map((segment) => segment._tag)).toEqual([
      "inline",
      "deleted",
      "inline",
      "added",
    ]);
    expect(inline(segments[2]!).deletions[0]?.content.firstChild?.text).toBe("two");
  });

  it("highlights the whole unquoted list item, including its marker", () => {
    const herb = schema.node("list", null, [
      p(text("Herbs")),
      schema.node("list", null, p(text("Rosemary"))),
    ]);

    const before = makeDoc(schema.node("blockquote", null, herb));
    const review = inline(RecordDiffEngine.diffDocs(before, makeDoc(herb)).segments[0]!);
    expect(review.attributes).toHaveLength(1);
    expect(review.attributes[0]).toMatchObject({ from: 0, to: herb.nodeSize });
  });

  it("keeps empty paragraphs, dividers, code, and tables in an unquoted run", () => {
    const table = MdParse.parse("| Name |\n| --- |\n| Herbs |").firstChild!;

    const blocks = [
      p(text("Intro")),
      p(),
      schema.node("horizontalRule"),
      schema.node("codeBlock", null, text("foo")),
      table,
    ];

    const before = makeDoc(schema.node("blockquote", null, blocks));
    const after = makeDoc(...blocks);
    const result = RecordDiffEngine.diffDocs(before, after);
    expect(result.segments).toHaveLength(1);
    const review = inline(result.segments[0]!);
    expect(review.doc.eq(after)).toBe(true);
    expect(review.attributes.map((item) => review.doc.nodeAt(item.from))).toEqual(blocks);
    const reverse = RecordDiffEngine.diffDocs(after, before);
    expect(inline(reverse.segments[0]!).blocks).toEqual([]);
    expect(review.blocks).toEqual([]);
  });

  it("folds renumbered context using the resulting numbers", () => {
    const numbered = (lines: string[]) => {
      return MdParse.parse(lines.map((line, i) => i + 1 + ". " + line).join("\n"));
    };

    const steps = Array.from({ length: 100 }, (_, i) => "Step " + i);
    const before = numbered(steps);
    const after = numbered(["New", ...steps]);

    for (const [a, b, kind, order] of [
      [before, after, "added", 2],
      [after, before, "deleted", 1],
    ] as const) {
      const { segments } = RecordDiffEngine.diffDocs(a, b);
      expect(segments.map((segment) => segment._tag)).toEqual([
        kind,
        "unchanged",
        "unchangedSummary",
      ]);
      const context = segments[1]!;

      if (!makeBodyDiffSegment.$is("unchanged")(context)) throw new Error("Missing context");
      expect(context.doc.firstChild?.attrs.order).toBe(order);
      expect(segments[2]).toEqual(makeBodyDiffSegment.unchangedSummary({ count: 99 }));
    }

    const converted = makeDoc(
      schema.node("list", null, p(text("Step 0"))),
      ...numbered(steps.slice(1)).content.content,
    );

    const { segments } = RecordDiffEngine.diffDocs(before, converted);
    expect(segments[0]).toEqual(
      makeBodyDiffSegment.stacked({
        beforeDoc: makeDoc(before.child(0)),
        afterDoc: makeDoc(converted.child(0)),
      }),
    );
    expect(segments.at(-1)).toEqual(makeBodyDiffSegment.unchangedSummary({ count: 98 }));
  });

  it("uses the same numbering rules for snapshot equality, including nested lists", () => {
    const lists = (first: number | null, second: number | null) => {
      return [
        schema.node("list", { kind: "ordered", order: first }, p(text("Design"))),
        schema.node("list", { kind: "ordered", order: second }, p(text("Ship"))),
      ];
    };

    const nested = (first: number | null, second: number | null) => {
      return makeDoc(
        ...lists(first, second),
        schema.node("blockquote", null, lists(first, second)),
        schema.node("list", null, [p(text("Project")), ...lists(first, second)]),
      );
    };

    const editor = nested(null, null);
    const parsed = nested(1, 2);
    expect(RecordDiffEngine.snapshotEquals(makeSnapshot(editor), makeSnapshot(parsed))).toBe(true);
    expect(RecordDiffEngine.diffDocs(editor, parsed).hasChanges).toBe(false);

    for (const start of [0, 4]) {
      const custom = nested(start, null);
      expect(RecordDiffEngine.snapshotEquals(makeSnapshot(editor), makeSnapshot(custom))).toBe(
        false,
      );
      expect(RecordDiffEngine.diffDocs(editor, custom).hasChanges).toBe(true);
    }
  });

  it("keeps a removed numbered item out of the resulting nested counter", () => {
    const before = MdParse.parse("- Project\n  1. Design\n  2. Test\n  3. Ship");
    const after = MdParse.parse("- Project\n  1. Design\n  2. Ship");
    expect(RecordDiffEngine.diffDocs(before, after).segments).toEqual([
      makeBodyDiffSegment.stacked({ beforeDoc: before, afterDoc: after }),
    ]);
  });

  it("keeps the introduction edit separate from a large paste at the end", () => {
    const middle = Array.from({ length: 39 }, (_, i) => p(text("Paragraph " + i)));
    const paste = Array.from({ length: 130 }, (_, i) => p(text("New " + i)));
    const before = makeDoc(p(text("Buy two pots")), ...middle);
    const after = makeDoc(p(text("Buy three pots")), ...middle, ...paste);
    const { segments } = RecordDiffEngine.diffDocs(before, after);
    expect(inline(segments[0]!).deletions[0]?.content.firstChild?.text).toBe("two");
    expect(segments).toContainEqual(makeBodyDiffSegment.unchangedSummary({ count: 37 }));
    expect(segments.at(-1)).toEqual(makeBodyDiffSegment.added({ afterDoc: makeDoc(...paste) }));
  });

  it("keeps context when a paste exceeds the alignment budget", () => {
    const old = Array.from({ length: 100 }, (_, i) => p(text("Old " + i)));
    const added = Array.from({ length: 1025 }, (_, i) => p(text("New " + i)));
    const result = RecordDiffEngine.diffDocs(makeDoc(...old), makeDoc(...old, ...added));
    expect(result.segments.map((s) => s._tag)).toEqual(["unchangedSummary", "unchanged", "added"]);
    expect(result.segments.at(-1)).toEqual(
      makeBodyDiffSegment.added({ afterDoc: makeDoc(...added) }),
    );
  });

  it("pairs changed cells by column", () => {
    const table = (row: string) => {
      return MdParse.parse("|Project|Assignee|Status|\n|---|---|---|\n" + row);
    };

    const result = RecordDiffEngine.diffDocs(
      table("|Release|Anna|Planned|"),
      table("|Release|Eve|Done|"),
    );

    const review = inline(result.segments[0]!);
    expect(review.deletions.map((d) => d.content.textBetween(0, d.content.size))).toEqual([
      "Anna",
      "Planned",
    ]);
    expect(review.insertions.map((i) => review.doc.textBetween(i.from, i.to))).toEqual([
      "Eve",
      "Done",
    ]);
  });

  it("ignores automatic renumbering during an agent edit", () => {
    const before = MdParse.parse("1. Research\n2. Write report");

    const after = EditDocument.apply(before, [
      { kind: "body.replace", text: "Write report", with: "Write draft report" },
    ]);

    const result = RecordDiffEngine.diffDocs(before, after);
    const review = inline(result.segments.at(-1)!);
    expect(review.doc.firstChild?.attrs.order).toBe(2);
    expect(review.insertions.map((i) => review.doc.textBetween(i.from, i.to))).toEqual(["draft "]);
  });

  it("keeps an explicit change to the starting number visible", () => {
    const start = (order: number) => {
      return makeDoc(schema.node("list", { kind: "ordered", order }, p(text("Ship"))));
    };

    const before = start(2);
    const after = start(5);
    expect(RecordDiffEngine.diffDocs(before, after).segments).toEqual([
      makeBodyDiffSegment.stacked({ beforeDoc: before, afterDoc: after }),
    ]);
  });

  it("uses whole snapshots for edited stream references", () => {
    const streamBefore = makeDoc(
      p(schema.node("streamRef", { filter: [], sort: "date", view: "full" })),
    );

    const streamAfter = makeDoc(
      p(schema.node("streamRef", { filter: [], sort: "updated", view: "snippets" })),
    );

    expect(
      RecordDiffEngine.diffDocs(streamBefore, streamAfter).segments.map((s) => s._tag),
    ).toEqual(["stacked"]);
  });

  it("preserves cell and row positions when deleting or inserting a row before an edit", () => {
    const row = (a: string, b: string) => {
      return schema.node(
        "tableRow",
        null,
        [a, b].map((label) => schema.node("tableCell", null, [p(text(label))])),
      );
    };

    const table = (...rows: ProseMirrorNode[]) => makeDoc(schema.node("table", null, rows));
    const removed = row("Sage", "Rarely");
    const before = table(removed, row("Basil", "Every day"));
    const after = table(row("Basil", "Every week"));

    for (const [left, right, kind, value] of [
      [before, after, "deleted", "week"],
      [after, before, "added", "day"],
    ] as const) {
      const diff = RecordDiffEngine.diffDocs(left, right);
      const review = inline(diff.segments[0]!);
      review.doc.check();
      expect(review.blocks).toEqual([{ kind, from: 1, to: 1 + removed.nodeSize }]);
      expect(review.doc.nodeAt(1)?.eq(removed)).toBe(true);
      const added = review.insertions[0]!;
      expect(review.doc.textBetween(added.from, added.to)).toBe(value);
      expect(review.deletions[0]?.pos).toBe(added.from);
      expect(before.firstChild?.childCount).toBe(2);
      expect(after.firstChild?.childCount).toBe(1);
    }
  });

  it("stacks incompatible table column layouts", () => {
    const cell = (label: string) => schema.node("tableCell", null, [p(text(label))]);

    const table = (labels: string[]) => {
      return makeDoc(schema.node("table", null, [schema.node("tableRow", null, labels.map(cell))]));
    };

    const before = table(["A", "B"]);
    const after = table(["A", "B", "C"]);
    expect(RecordDiffEngine.diffDocs(before, after).segments).toEqual([
      makeBodyDiffSegment.stacked({ beforeDoc: before, afterDoc: after }),
    ]);
  });

  it("keeps a word edit inline beside a new paragraph", () => {
    const before = makeDoc(p(text("Buy two clay pots")));
    const after = makeDoc(p(text("Buy three clay pots")), p(text("Check the soil.")));
    const diff = RecordDiffEngine.diffDocs(before, after);
    expect(diff.segments.map((s) => s._tag)).toEqual(["inline", "added"]);
    expect(inline(diff.segments[0]!).deletions[0]?.content.firstChild?.text).toBe("two");
  });

  it("keeps both sides of ambiguous changes and groups adjacent additions", () => {
    const before = makeDoc(p(text("Buy two clay pots")));
    const after = makeDoc(p(text("Buy three clay pots")), p(text("Buy four clay pots")));
    expect(RecordDiffEngine.diffDocs(before, after).segments).toEqual([
      makeBodyDiffSegment.deleted({ beforeDoc: before }),
      makeBodyDiffSegment.added({ afterDoc: after }),
    ]);
  });

  it("handles whole-block additions, deletions, and collapses distant unchanged context", () => {
    const blocks = Array.from({ length: 8 }, (_, idx) => p(text(`Paragraph ${idx}`)));
    const before = makeDoc(...blocks);
    const after = makeDoc(...blocks.slice(0, 4), p(text("Inserted paragraph")), ...blocks.slice(4));

    const diff = RecordDiffEngine.diffDocs(before, after, { contextBlocks: 1 });
    expect(diff.segments.map((s) => s._tag)).toEqual([
      "unchangedSummary",
      "unchanged",
      "added",
      "unchanged",
      "unchangedSummary",
    ]);

    const deletedDiff = RecordDiffEngine.diffDocs(after, before, { contextBlocks: 1 });
    expect(deletedDiff.segments.map((s) => s._tag)).toEqual([
      "unchangedSummary",
      "unchanged",
      "deleted",
      "unchanged",
      "unchangedSummary",
    ]);
  });
});

describe("RecordDiffEngine.diffFields", () => {
  it("hides implicit note type on creation and reports changed fields", () => {
    const propId = Model.RecordId.make("prop-status");
    const ruleId = Model.RecordId.make("rule-project");
    const doc = makeDoc(p(text("Body")));

    const before = makeSnapshot(doc, {
      date: "2026-11-26",
      attrs: {
        tag: "note",
        props: [{ path: [], propId, value: Model.PropValue.cases.text.make({ val: "draft" }) }],
        rule_expects: [{ propId, value: Model.RuleExpectation.cases.optional.make({}) }],
      },
    });

    expect(RecordDiffEngine.visibleFields(before).map((f) => f.key)).toEqual([
      "date",
      `prop:${propId}`,
      `ruleExpect:${propId}`,
    ]);

    const after = makeSnapshot(doc, {
      date: "2026-11-27",
      attrs: {
        tag: "rule",
        props: [
          { path: [], propId, value: Model.PropValue.cases.text.make({ val: "published" }) },
          { path: [ruleId], propId, value: Model.PropValue.cases.bool.make({ val: true }) },
        ],
        rule_expects: [{ propId, value: Model.RuleExpectation.cases.required.make({}) }],
      },
    });

    const changes = RecordDiffEngine.diffFields(before, after);
    expect(changes.map((c) => c.key)).toEqual([
      "date",
      "tag",
      `prop:${propId}`,
      `prop:${ruleId}:${propId}`,
      `ruleExpect:${propId}`,
    ]);
  });
});
