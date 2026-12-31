import * as Model from "@manotes/model";
import { BuiltinAttrs } from "../../builtin-attrs";
import dedent from "dedent";
import { createEditor, union } from "prosekit/core";
import { defineAppSchema } from "../../editor.schema";
import { defineAppTableExtension } from "../../editor/table/spec";
import { describe, expect, it } from "vite-plus/test";
import { RECORD_SCHEMA } from "../app-schema";
import { MdParse } from "./parse";
import { MdSerialize } from "./serialize";
import { StreamRefSpec } from "../../editor/stream-ref/spec";

describe("app Markdown conversion", () => {
  it.each(["list", "blockquote"])("keeps code fences inside %s containers", (container) => {
    const paragraph = (text: string) => {
      return RECORD_SCHEMA.node("paragraph", null, RECORD_SCHEMA.text(text));
    };

    const code = RECORD_SCHEMA.node(
      "codeBlock",
      { language: "ts" },
      RECORD_SCHEMA.text("const n = 1;"),
    );

    const content = [
      ...(container === "list" ? [paragraph("parent")] : []),
      RECORD_SCHEMA.node(container, null, [code]),
      RECORD_SCHEMA.node("list", null, [
        RECORD_SCHEMA.node("paragraph", null, RECORD_SCHEMA.node("backlink", { id: "after-code" })),
      ]),
    ];

    const doc = RECORD_SCHEMA.node("doc", null, [RECORD_SCHEMA.node(container, null, content)]);

    expect(MdParse.parse(MdSerialize.serialize(doc)).eq(doc)).toBe(true);
  });

  it.each([" ", "\t", " \t\n"])("preserves whitespace-only paragraphs: %j", (text) => {
    const paragraph = RECORD_SCHEMA.node("paragraph", null, RECORD_SCHEMA.text(text));

    const doc = RECORD_SCHEMA.node("doc", null, [
      paragraph,
      RECORD_SCHEMA.node("list", null, [paragraph]),
      RECORD_SCHEMA.node("blockquote", null, [paragraph]),
    ]);

    expect(MdParse.parse(MdSerialize.serialize(doc)).eq(doc)).toBe(true);
  });

  it.each([
    dedent`
      - first
      - second
        - nested
          - deeper
      - last
    `,
    dedent`
      3. third
      4. fourth
         - nested
      5. fifth
    `,
    dedent`
      - [ ] open
      - [x] done
        - [X] nested
      - ordinary
    `,
    dedent`
      - first paragraph

        second paragraph

        > quote

      - next item
    `,
  ])("preserves FlatList nesting and item content: %s", (markdown) => {
    const doc = MdParse.parse(markdown);
    const output = MdSerialize.serialize(doc);
    expect(MdParse.parse(output).toJSON()).toEqual(doc.toJSON());
    expect(MdSerialize.serialize(MdParse.parse(output))).toBe(output);
  });

  it("maps Markdown marks to app mark names in both directions", () => {
    const markdown = "**bold** *italic* ~~strike~~ `code` [link](https://example.com)";
    const doc = MdParse.parse(markdown);
    const paragraph = doc.firstChild!;
    expect([0, 2, 4, 6, 8].map((index) => paragraph.child(index).marks[0]!.type.name)).toEqual([
      "bold",
      "italic",
      "strike",
      "code",
      "link",
    ]);
    expect(MdSerialize.serialize(doc).trimEnd()).toBe(markdown);
  });

  it("uses FlatList items without wrapper nodes", () => {
    const doc = MdParse.parse(dedent`
      3. third
      4. fourth
         - [x] nested

      - plain
    `);

    expect(doc.childCount).toBe(3);
    expect(doc.child(0).type.name).toBe("list");
    expect(doc.child(0).attrs).toMatchObject({ kind: "ordered", order: 1 });
    expect(doc.child(1).attrs).toMatchObject({ kind: "ordered", order: 2 });
    expect(doc.child(1).child(1).attrs).toMatchObject({ kind: "task", checked: true });
    expect(doc.child(2).attrs.kind).toBe("toggle");
  });

  it("maps Manotes record links to atoms and resolves display labels only on export", () => {
    const doc = MdParse.parse(
      "See [**Display**](manotes://record/record%20%281%29) and [remote](https://example.com/record.md).",
    );

    const backlink = doc.firstChild!.child(1);
    expect(backlink.type.name).toBe("backlink");
    expect(backlink.attrs.id).toBe("record (1)");
    const output = MdSerialize.serialize(doc, { backlinkLabel: () => "A [label] *with* marks" });
    expect(output).toContain("[A \\[label\\] \\*with\\* marks](manotes://record/record%20%281%29)");
    expect(MdParse.parse(output).toJSON()).toEqual(doc.toJSON());
    expect(MdSerialize.serialize(doc)).toContain("[record (1)]");
  });

  it("preserves text and marks around adjacent backlinks", () => {
    const doc = MdParse.parse(
      "Before **[one](manotes://record/one)[two](manotes://record/two)** after [web](https://example.com).",
    );

    const paragraph = doc.firstChild!;
    expect(paragraph.child(0).text).toBe("Before ");
    expect(paragraph.child(1).attrs.id).toBe("one");
    expect(paragraph.child(2).attrs.id).toBe("two");
    expect(paragraph.child(1).marks[0]!.type.name).toBe("bold");
    expect(paragraph.child(2).marks[0]!.type.name).toBe("bold");
    expect(paragraph.child(3).text).toBe(" after ");
    expect(MdParse.parse(MdSerialize.serialize(doc)).eq(doc)).toBe(true);
  });

  it("round-trips stream settings as an inline ref without a pane identity or URL", () => {
    const attrs = StreamRefSpec.decodeAttrs({
      paneId: "source-pane",
      href: "https://old-device.example/graph",
      filter: [
        Model.makeFilterExpr.cmp({ val: ["_tag", "=", "note"] }),
        Model.makeFilterExpr.cmp({ val: ["title", "exists", true] }),
        Model.makeFilterExpr.cmp({ val: ["body", "contains", "a & b [x] (é)!"] }),
        Model.makeFilterExpr.cmp({
          val: [["link", "->", Model.RecordId.make("project")], "exists", true],
        }),
        Model.makeFilterExpr.cmp({
          val: [["link", "<-", Model.RecordId.make("article")], "exists", true],
        }),
        Model.makeFilterExpr.cmp({
          val: [
            ["prop", BuiltinAttrs.dateId],
            "=",
            Model.PropValue.cases.date.make({ val: "2026-10-04" }),
          ],
        }),
      ],
      sort: "updated",
      view: "snippets",
    });

    const doc = RECORD_SCHEMA.node(
      "doc",
      null,
      RECORD_SCHEMA.node("paragraph", null, [
        RECORD_SCHEMA.text("See "),
        RECORD_SCHEMA.node("streamRef", attrs),
        RECORD_SCHEMA.text(" for more."),
      ]),
    );

    const markdown = MdSerialize.serialize(doc);

    expect(attrs).not.toHaveProperty("paneId");
    expect(attrs).not.toHaveProperty("href");
    expect(MdParse.parse(markdown).toJSON()).toEqual(doc.toJSON());
    expect(markdown).toContain(
      '(<manotes://stream/{"filter":[{"_tag":"cmp","val":["_tag","=","note"]}',
    );
    expect(
      StreamRefSpec.renderLabels(
        StreamRefSpec.labels({
          filter: [Model.makeFilterExpr.cmp({ val: ["_tag", "=", "prop"] })],
          sort: "updated",
          view: "full",
        }),
      ),
    ).toBe("Properties · updated");
    expect(
      StreamRefSpec.renderLabels(
        StreamRefSpec.labels({
          filter: [Model.makeFilterExpr.cmp({ val: ["_tag", "=", "note"] })],
          sort: "date",
          view: "full",
        }),
      ),
    ).toBe("Documents");
    expect(StreamRefSpec.renderLabels(StreamRefSpec.labels(attrs))).toContain("snippets");
    expect(
      StreamRefSpec.decodeAttrs({
        filter: [Model.makeFilterExpr.cmp({ val: ["_tag", "=", "note"] })],
      }),
    ).toMatchObject({
      sort: "date",
      view: "full",
    });
    expect(() => StreamRefSpec.decodeAttrs({ ...attrs, sort: "invalid" })).toThrow();
    expect(() => MdParse.parse("[Stream](manotes://stream/%7Bbroken)")).toThrow();
  });

  it("distinguishes escaped task markers from actual tasks", () => {
    const doc = MdParse.parse(dedent`
      - \[x] literal
      - [X] checked
      - [ ] unchecked
    `);

    expect(doc.child(0).attrs.kind).toBe("toggle");
    expect(doc.child(0).textContent).toBe("[x] literal");
    expect(doc.child(1).attrs).toMatchObject({ kind: "task", checked: true });
    expect(doc.child(2).attrs).toMatchObject({ kind: "task", checked: false });
  });

  it("leaves old record and stream syntax as ordinary links", () => {
    const markdown = "[Note](note.md) [Note](./note.md) [Stream](stream:%7B%7D)";
    const doc = MdParse.parse(markdown);
    expect(MdSerialize.serialize(doc)).toBe(markdown + "\n");
    expect(doc.firstChild!.child(0).marks[0]!.type.name).toBe("link");
    expect(doc.firstChild!.child(2).marks[0]!.type.name).toBe("link");
    expect(doc.firstChild!.child(4).marks[0]!.type.name).toBe("link");
  });

  it.each([
    ["date", "full", { filter: [] }],
    ["updated", "full", { filter: [], sort: "updated" }],
    ["date", "snippets", { filter: [], view: "snippets" }],
  ])("omits default stream settings for %s and %s", (sort, view, encoded) => {
    const node = RECORD_SCHEMA.node("streamRef", { filter: [], sort, view });
    const markdown = MdSerialize.inline(node);
    expect(markdown).toContain(`(<manotes://stream/${JSON.stringify(encoded)}>)`);
    expect(MdParse.parse(markdown).child(0).child(0).eq(node)).toBe(true);
  });

  it("reads previously encoded stream references", () => {
    const doc = MdParse.parse("[All records](manotes://stream/%7B%22filter%22%3A%5B%5D%7D)");
    expect(MdSerialize.serialize(doc)).toBe('[All records](<manotes://stream/{"filter":[]}>)\n');
  });

  it("keeps nested filters readable as JSON and intact in Markdown tables", () => {
    const filter = [
      Model.makeFilterExpr.not({
        val: Model.makeFilterExpr.cmp({
          val: ["body", "contains", 'a "quote" \\ | [link](x) <tag> &amp; /?# %20\n雪'],
        }),
      }),
    ];

    const node = RECORD_SCHEMA.node("streamRef", { filter });
    const markdown = MdSerialize.inline(node);

    const data = markdown.split("manotes://stream/")[1]!.slice(0, -2);
    expect(JSON.parse(data)).toEqual({ filter });
    const paragraph = RECORD_SCHEMA.node("paragraph", null, node);
    const header = RECORD_SCHEMA.node("tableHeaderCell", null, paragraph);
    const row = RECORD_SCHEMA.node("tableRow", null, header);
    const doc = RECORD_SCHEMA.node("doc", null, RECORD_SCHEMA.node("table", null, row));
    expect(MdParse.parse(MdSerialize.serialize(doc)).eq(doc)).toBe(true);
  });

  it("does not mistake relative links for backlinks", () => {
    const doc = MdParse.parse(
      "[asset](./asset.png) [parent](../record.md) [fragment](./record.md#section)",
    );

    expect(doc.firstChild!.child(0).marks[0]!.type.name).toBe("link");
    expect(doc.firstChild!.child(2).marks[0]!.type.name).toBe("link");
    expect(doc.firstChild!.child(4).marks[0]!.type.name).toBe("link");
  });

  it("preserves code whitespace and chooses a long enough fence", () => {
    // Keep the boundary whitespace explicit, since dedent normally trims it.
    const text =
      "  " +
      dedent`
      code${"  "}
      \`\`\`\`
    ` +
      "\n\n";

    const doc = RECORD_SCHEMA.node(
      "doc",
      null,
      RECORD_SCHEMA.node("codeBlock", { language: "ts" }, RECORD_SCHEMA.text(text)),
    );

    expect(MdSerialize.serialize(doc)).toContain("`````ts");
    expect(MdParse.parse(MdSerialize.serialize(doc)).eq(doc)).toBe(true);
  });

  it("records contiguous block spans with separators on the following block", () => {
    const doc = MdParse.parse(dedent`
      # Heading

      Paragraph

      - one
      - two

      \`\`\`
      code
      \`\`\`
    `);

    const { markdown, blocks } = MdSerialize.withBlockSpans(doc);
    expect(markdown).toBe(MdSerialize.serialize(doc));
    expect(blocks).toHaveLength(doc.childCount);
    expect(blocks[0]!.mdFrom).toBe(0);
    expect(blocks.at(-1)!.mdTo).toBe(markdown.length);
    blocks.forEach((block, index) => {
      if (index) expect(block.mdFrom).toBe(blocks[index - 1]!.mdTo);
      expect(
        MdParse.parse(markdown.slice(block.mdFrom, block.mdTo)).firstChild!.eq(doc.child(index)),
      ).toBe(true);
    });
  });

  it("exports empty paragraphs as blank lines and keeps nested content", () => {
    const empty = RECORD_SCHEMA.node("paragraph");
    const text = RECORD_SCHEMA.node("paragraph", null, RECORD_SCHEMA.text("text"));

    const doc = RECORD_SCHEMA.node("doc", null, [
      empty,
      empty,
      text,
      empty,
      empty,
      RECORD_SCHEMA.node("blockquote", null, [empty, text, empty]),
      RECORD_SCHEMA.node("list", { kind: "toggle" }, [empty, text, empty]),
      RECORD_SCHEMA.node("list", { kind: "task", checked: true }, [empty, text, empty]),
      RECORD_SCHEMA.node("list", { kind: "ordered", order: 1 }, [empty, text, empty]),
      empty,
    ]);

    const { markdown, blocks } = MdSerialize.withBlockSpans(doc);
    const parts = blocks.map(({ mdFrom, mdTo }) => markdown.slice(mdFrom, mdTo));
    expect(parts.slice(0, 5)).toEqual(["\n", "\n\n", "\ntext\n", "\n\n", "\n\n"]);
    expect(parts.at(-1)).toBe("\n\n");
    const parsed = MdParse.parse(markdown);
    expect(parsed.childCount).toBe(5);
    expect(parsed.textContent).toBe("text".repeat(5));
    expect(parsed.child(1).type.name).toBe("blockquote");
    expect(parsed.child(2).attrs.kind).toBe("toggle");
    expect(parsed.child(3).attrs).toMatchObject({ kind: "task", checked: true });
    expect(parsed.child(4).attrs.kind).toBe("ordered");
  });

  it("keeps HTML comments literal in text, code, and table cells", () => {
    const marker = "<!-- comment -->";
    const paragraph = RECORD_SCHEMA.node("paragraph", null, RECORD_SCHEMA.text(marker));
    const code = RECORD_SCHEMA.node("codeBlock", null, RECORD_SCHEMA.text(marker));
    const cell = (type: string) => RECORD_SCHEMA.node(type, null, paragraph);

    const table = RECORD_SCHEMA.node("table", null, [
      RECORD_SCHEMA.node("tableRow", null, cell("tableHeaderCell")),
      RECORD_SCHEMA.node("tableRow", null, cell("tableCell")),
    ]);

    const doc = RECORD_SCHEMA.node("doc", null, [paragraph, code, table]);
    const markdown = MdSerialize.serialize(doc);
    expect(markdown).toContain("\\<!-- comment -->");
    expect(MdParse.parse(markdown).eq(doc)).toBe(true);
  });

  it("removes unsupported image and underline types and link browser attributes", () => {
    expect(RECORD_SCHEMA.nodes.image).toBeUndefined();
    expect(RECORD_SCHEMA.marks.underline).toBeUndefined();
    expect(
      RECORD_SCHEMA.mark("link", { href: "https://example.com", target: "_blank", rel: "nofollow" })
        .attrs,
    ).toEqual({ href: "https://example.com" });
    expect(() => MdParse.parse("![alt](image.png)")).toThrow(/image/);
  });

  it.each([
    "| A | B |\n| --- | --- |\n| one | two |",
    "| A | B | C |\n| :--- | :---: | ---: |\n| one | | three |",
    "| **bold** | *italic* |\n| --- | --- |\n| ~~strike~~ | `code` |",
    "| A | B |\n| --- | --- |\n| a\\|b | `c\\|d` |",
    "| A | B |\n| --- | --- |\n| [record](manotes://record/record) | [web](https://example.com) |",
    "| Empty |\n| --- |",
    "> | A | B |\n> | --- | --- |\n> | one | two |",
    "- item\n\n  | A | B |\n  | --- | --- |\n  | one | two |",
  ])("round-trips Markdown tables: %s", (markdown) => {
    const doc = MdParse.parse(markdown);
    const output = MdSerialize.serialize(doc);
    expect(MdParse.parse(output).eq(doc)).toBe(true);
    expect(MdSerialize.serialize(MdParse.parse(output))).toBe(output);
  });

  it("round-trips an editor-created aligned table with a stream ref and records its block span", () => {
    const cell = (type: string, content: ReturnType<typeof RECORD_SCHEMA.text>[]) => {
      return RECORD_SCHEMA.node(
        type,
        { align: "center" },
        RECORD_SCHEMA.node("paragraph", null, content),
      );
    };

    const table = RECORD_SCHEMA.node("table", null, [
      RECORD_SCHEMA.node("tableRow", null, cell("tableHeaderCell", [RECORD_SCHEMA.text("Header")])),
      RECORD_SCHEMA.node(
        "tableRow",
        null,
        cell("tableCell", [
          RECORD_SCHEMA.text("pipe |", [RECORD_SCHEMA.mark("bold")]),
          RECORD_SCHEMA.text(" "),
          RECORD_SCHEMA.node(
            "streamRef",
            StreamRefSpec.decodeAttrs({
              filter: [Model.makeFilterExpr.cmp({ val: ["_tag", "=", "note"] })],
            }),
          ),
        ]),
      ),
    ]);

    const doc = RECORD_SCHEMA.node("doc", null, [
      RECORD_SCHEMA.node("paragraph", null, RECORD_SCHEMA.text("before")),
      table,
    ]);

    const { markdown, blocks } = MdSerialize.withBlockSpans(doc);
    expect(MdParse.parse(markdown).toJSON()).toEqual(doc.toJSON());
    expect(
      MdParse.parse(markdown.slice(blocks[1]!.mdFrom, blocks[1]!.mdTo)).firstChild!.eq(table),
    ).toBe(true);
  });

  it("keeps table editing within the supported schema", () => {
    const editor = createEditor({ extension: union(defineAppSchema(), defineAppTableExtension()) });
    editor.commands.insertTable({ row: 2, col: 2 });
    const table = editor.state.doc.firstChild!;
    expect(table.type.name).toBe("table");
    expect(table.firstChild!.firstChild!.type.name).toBe("tableHeaderCell");
    expect(editor.commands).not.toHaveProperty("mergeTableCells");
    expect(editor.commands).not.toHaveProperty("splitTableCell");
    editor.commands.selectTableCell({ pos: 4 });
    expect(editor.commands.addTableRowBelow.canExec()).toBe(true);
    editor.commands.addTableRowBelow();
    expect(editor.state.doc.firstChild!.childCount).toBe(3);
    expect(
      MdParse.parse(MdSerialize.serialize(editor.state.doc), editor.schema).firstChild!.eq(
        editor.state.doc.firstChild!,
      ),
    ).toBe(true);
  });

  it.each([
    "addTableRowAbove",
    "addTableRowBelow",
    "addTableColumnBefore",
    "addTableColumnAfter",
    "deleteTableRow",
    "deleteTableColumn",
  ] as const)("keeps a Markdown-compatible table after %s", (command) => {
    const editor = createEditor({
      extension: union(defineAppSchema(), defineAppTableExtension()),
      defaultContent: MdParse.parse("| A | B |\n| :---: | ---: |\n| one | two |").toJSON(),
    });

    editor.commands.selectTableCell({ pos: 4 });
    expect(editor.commands[command]()).toBe(true);
    expect(editor.state.doc.firstChild!.type.name).toBe("table");
    expect(() => editor.state.doc.check()).not.toThrow();

    if (
      command === "addTableRowAbove" ||
      command === "addTableRowBelow" ||
      command === "deleteTableRow"
    ) {
      expect(editor.state.doc.firstChild!.firstChild!.child(0).attrs.align).toBe("center");
      expect(editor.state.doc.firstChild!.firstChild!.child(1).attrs.align).toBe("right");
    }

    expect(
      MdParse.parse(MdSerialize.serialize(editor.state.doc), editor.schema).eq(editor.state.doc),
    ).toBe(true);
  });

  it("preserves column alignment when adding rows and columns", () => {
    const doc = MdParse.parse("| A | B |\n| :---: | ---: |\n| one | two |");

    const editor = createEditor({
      extension: union(defineAppSchema(), defineAppTableExtension()),
      defaultContent: doc.toJSON(),
    });

    editor.commands.selectTableCell({ pos: 4 });
    editor.commands.addTableRowBelow();
    editor.commands.addTableColumnAfter();
    expect(editor.state.doc.firstChild!.childCount).toBe(3);
    expect(editor.state.doc.firstChild!.firstChild!.childCount).toBe(3);
    expect(
      MdParse.parse(MdSerialize.serialize(editor.state.doc), editor.schema).eq(editor.state.doc),
    ).toBe(true);
  });

  it("rejects merged cells, multi-block cells, ragged rows, missing headers, and cell line breaks", () => {
    const paragraph = RECORD_SCHEMA.node("paragraph", null, RECORD_SCHEMA.text("cell"));
    const cell = RECORD_SCHEMA.node("tableCell", null, paragraph);
    const header = RECORD_SCHEMA.node("tableHeaderCell", null, paragraph);
    const row = (cells: (typeof cell)[]) => RECORD_SCHEMA.node("tableRow", null, cells);

    const exportRows = (rows: ReturnType<typeof row>[]) => {
      return MdSerialize.serialize(
        RECORD_SCHEMA.node("doc", null, RECORD_SCHEMA.node("table", null, rows)),
      );
    };

    expect(() => exportRows([row([cell])])).toThrow(/header/);
    expect(() => exportRows([row([header, header]), row([cell])])).toThrow(/width/);
    expect(() => {
      return exportRows([
        row([header]),
        row([RECORD_SCHEMA.node("tableCell", { colspan: 2 }, paragraph)]),
      ]);
    }).toThrow();
    expect(() => {
      return exportRows([
        row([header]),
        row([RECORD_SCHEMA.node("tableCell", null, [paragraph, paragraph])]),
      ]);
    }).toThrow();

    const broken = RECORD_SCHEMA.node(
      "tableCell",
      null,
      RECORD_SCHEMA.node("paragraph", null, [
        RECORD_SCHEMA.text("a"),
        RECORD_SCHEMA.node("hardBreak"),
        RECORD_SCHEMA.text("b"),
      ]),
    );

    expect(() => exportRows([row([header]), row([broken])])).toThrow(/line breaks/);
  });

  it.each([
    "**bold *italic* text**",
    "[**bold** `code`](https://example.com)",
    "``code ` tick``",
    "\\*literal\\* \\_text\\_ \\~\\~strike\\~\\~",
    "before\\\nnext",
    "# Heading\n\n> quote\n\n---\n\nparagraph",
  ])("round-trips retained nodes and formatting combinations: %s", (markdown) => {
    const doc = MdParse.parse(markdown);
    expect(MdParse.parse(MdSerialize.serialize(doc)).eq(doc)).toBe(true);
  });

  it("rejects an unsupported internal list kind at schema validation", () => {
    expect(() => {
      return RECORD_SCHEMA.node("list", { kind: "bullet" }, RECORD_SCHEMA.node("paragraph"));
    }).toThrow();
  });

  it("numbers imported ordered items by position and resets each list run", () => {
    const doc = MdParse.parse(dedent`
      3. first
      1. second

      - outer

        7. nested first
        2. nested second

      8. new run
    `);

    expect(doc.child(0).attrs.order).toBe(1);
    expect(doc.child(1).attrs.order).toBe(2);
    expect(doc.child(2).child(1).attrs.order).toBe(1);
    expect(doc.child(2).child(2).attrs.order).toBe(2);
    expect(doc.child(3).attrs.order).toBe(1);
    expect(MdParse.parse(MdSerialize.serialize(doc)).eq(doc)).toBe(true);
  });

  it("overrides stored numbering on export without mutating the source", () => {
    const paragraph = RECORD_SCHEMA.node("paragraph", null, RECORD_SCHEMA.text("item"));
    const nested = RECORD_SCHEMA.node("list", { kind: "ordered", order: 9 }, paragraph);

    const doc = RECORD_SCHEMA.node("doc", null, [
      RECORD_SCHEMA.node("list", { kind: "ordered", order: 3 }, [paragraph, nested]),
      RECORD_SCHEMA.node("list", { kind: "ordered", order: 1 }, paragraph),
      RECORD_SCHEMA.node("list", { kind: "ordered" }, paragraph),
      paragraph,
      RECORD_SCHEMA.node("list", { kind: "ordered", order: 42 }, paragraph),
    ]);

    const before = doc.toJSON();
    const { markdown, blocks } = MdSerialize.withBlockSpans(doc);
    expect(markdown.match(/^\d+\. /gm)).toEqual(["1. ", "2. ", "3. ", "1. "]);
    expect(markdown).toContain("   1. item");
    expect(markdown.slice(blocks[1]!.mdFrom, blocks[1]!.mdTo)).toContain("2. item");
    expect(MdParse.parse(markdown).child(0).child(1).attrs.order).toBe(1);
    expect(doc.toJSON()).toEqual(before);
  });

  it.each([
    42,
    "`ts",
    dedent`
    ts
    injected
  `,
  ])("rejects invalid code languages: %s", (language) => {
    expect(() => {
      const code = RECORD_SCHEMA.node("codeBlock", { language }, RECORD_SCHEMA.text("code"));
      MdSerialize.serialize(RECORD_SCHEMA.node("doc", null, code));
    }).toThrow(/language|string/);
  });

  it("rejects non-boolean task state and empty backlink ids", () => {
    const task = RECORD_SCHEMA.node(
      "list",
      { kind: "task", checked: "false" },
      RECORD_SCHEMA.node("paragraph"),
    );

    expect(() => MdSerialize.serialize(RECORD_SCHEMA.node("doc", null, task))).toThrow(/boolean/);

    const paragraph = RECORD_SCHEMA.node(
      "paragraph",
      null,
      RECORD_SCHEMA.node("backlink", { id: "" }),
    );

    expect(() => MdSerialize.serialize(RECORD_SCHEMA.node("doc", null, paragraph))).toThrow(
      /nonempty string/,
    );
  });

  it("normalizes collapse state without mutating the source document", () => {
    const item = RECORD_SCHEMA.node(
      "list",
      { kind: "toggle", collapsed: true },
      RECORD_SCHEMA.node("paragraph", null, RECORD_SCHEMA.text("hidden")),
    );

    const doc = RECORD_SCHEMA.node("doc", null, item);
    const before = doc.toJSON();
    expect(MdParse.parse(MdSerialize.serialize(doc)).firstChild!.attrs.collapsed).toBe(false);
    expect(doc.toJSON()).toEqual(before);
  });
});
