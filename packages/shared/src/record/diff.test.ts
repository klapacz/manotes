import type { ProseMirrorNode } from "prosekit/pm/model";
import { describe, expect, it } from "vite-plus/test";
import { AttrsSchema } from "../attrs.schema";
import { RECORD_SCHEMA } from "../prosemirror/app-schema";
import { RecordSchema } from "../record.schema";
import {
  makeBodyDiffSegment,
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

  it("zips equal-length adjacent edited paragraphs into inline diffs", () => {
    const before = makeDoc(p(text("First alpha line")), p(text("Second beta line")));
    const after = makeDoc(p(text("First gamma line")), p(text("Second delta line")));

    const diff = RecordDiffEngine.diffDocs(before, after);

    expect(diff.hasChanges).toBe(true);
    expect(diff.segments.map((s) => s._tag)).toEqual(["inline", "inline"]);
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
    const idA = RecordSchema.Id.make("rec-a");
    const idB = RecordSchema.Id.make("rec-b");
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

  it("renders heading level changes and codeBlock language changes stacked", () => {
    const h2 = makeDoc(schema.node("heading", { level: 2 }, text("Title")));
    const h1 = makeDoc(schema.node("heading", { level: 1 }, text("Title")));
    const headingDiff = RecordDiffEngine.diffDocs(h2, h1);
    expect(headingDiff.segments.map((s) => s._tag)).toEqual(["stacked"]);

    const codePlain = makeDoc(schema.node("codeBlock", { language: "" }, text("const x = 1")));
    const codeTs = makeDoc(schema.node("codeBlock", { language: "ts" }, text("const x = 1")));
    const codeDiff = RecordDiffEngine.diffDocs(codePlain, codeTs);
    expect(codeDiff.segments.map((s) => s._tag)).toEqual(["stacked"]);
  });

  it("renders list checkbox toggles, streamRef edits, and table edits stacked", () => {
    const taskUnchecked = makeDoc(
      schema.node("list", { kind: "task", checked: false, collapsed: false }, [p(text("Ship v0"))]),
    );

    const taskChecked = makeDoc(
      schema.node("list", { kind: "task", checked: true, collapsed: false }, [p(text("Ship v0"))]),
    );

    expect(
      RecordDiffEngine.diffDocs(taskUnchecked, taskChecked).segments.map((s) => s._tag),
    ).toEqual(["stacked"]);

    const streamBefore = makeDoc(
      p(schema.node("streamRef", { filter: [], sort: "date", view: "full" })),
    );

    const streamAfter = makeDoc(
      p(schema.node("streamRef", { filter: [], sort: "updated", view: "snippets" })),
    );

    expect(
      RecordDiffEngine.diffDocs(streamBefore, streamAfter).segments.map((s) => s._tag),
    ).toEqual(["stacked"]);

    const cell = (label: string) => schema.node("tableCell", null, [p(text(label))]);

    const tableBefore = makeDoc(
      schema.node("table", null, [schema.node("tableRow", null, [cell("A"), cell("B")])]),
    );

    const tableAfter = makeDoc(
      schema.node("table", null, [schema.node("tableRow", null, [cell("A"), cell("C")])]),
    );

    expect(RecordDiffEngine.diffDocs(tableBefore, tableAfter).segments.map((s) => s._tag)).toEqual([
      "stacked",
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
    const propId = RecordSchema.Id.make("prop-status");
    const ruleId = RecordSchema.Id.make("rule-project");
    const doc = makeDoc(p(text("Body")));

    const before = makeSnapshot(doc, {
      date: "2026-11-26",
      attrs: {
        tag: "note",
        props: [{ path: [], propId, value: AttrsSchema.PropVal.cases.text.make({ val: "draft" }) }],
        rule_expects: [{ propId, value: AttrsSchema.RuleExpectation.cases.optional.make({}) }],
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
          { path: [], propId, value: AttrsSchema.PropVal.cases.text.make({ val: "published" }) },
          { path: [ruleId], propId, value: AttrsSchema.PropVal.cases.bool.make({ val: true }) },
        ],
        rule_expects: [{ propId, value: AttrsSchema.RuleExpectation.cases.required.make({}) }],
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
