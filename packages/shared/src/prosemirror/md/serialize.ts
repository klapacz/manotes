import type * as Model from "@manotes/model";
import { checkMarkdownTable, decodeTableCellAttrs } from "../../editor/table/spec";
import { Schema } from "effect";
import { defaultMarkdownSerializer, MarkdownSerializer } from "prosemirror-markdown";
import { Fragment, type Node } from "prosekit/pm/model";
import { numberOrderedLists } from "./number-ordered-lists";
import { BacklinkSpec } from "../../editor/backlink/spec";
import { StreamSettings } from "../../record/stream-settings";
import { StreamRefSpec } from "../../editor/stream-ref/spec";
import { decodeResolvedAppListAttrs } from "../../editor/list/spec";

export type Options = {
  readonly backlinkLabel?: (id: Model.RecordId) => string | undefined;
};

export type BlockSpan = { readonly mdFrom: number; readonly mdTo: number };

export interface WithBlockSpansResult {
  readonly markdown: string;
  readonly blocks: readonly BlockSpan[];
}

const CodeBlockAttrs = Schema.Struct({
  language: Schema.String.annotate({ expected: "a code block language string" }),
});

const decodeCodeBlockAttrs = Schema.decodeUnknownSync(CodeBlockAttrs);

/** Export supported content. Every retained node and mark has a Markdown representation.
 * Ordered items are numbered by position from one. Markdown does not retain
 * custom starting numbers, restarts, collapse state, or backlink display labels.
 */
export function serialize(doc: Node, options: Options = {}): string {
  return withBlockSpans(doc, options).markdown;
}

/** Render a single inline node without the document's trailing newline. */
export function inline(node: Node): string {
  return createSerializer({}).serialize(node.type.schema.node("paragraph", null, node));
}

/** Contiguous top-level spans, including separators in the following block. */
export function withBlockSpans(doc: Node, options: Options = {}): WithBlockSpansResult {
  doc.check();
  // Normalize numbering on a copy, ignoring stored order attributes without
  // mutating the input document.
  const numberedDoc = numberOrderedLists(doc);
  const serializer = createSerializer(options);
  let markdown = "";
  const blocks: BlockSpan[] = [];
  // Serialize each top-level block separately to measure its output without
  // accessing library internals. The one-block doc uses the same app schema.
  numberedDoc.forEach((node, _, index) => {
    // These are string offsets, not ProseMirror positions. Record the start
    // before adding the separator so every character belongs to one span.
    const mdFrom = markdown.length;

    if (index) markdown += "\n";
    // The library returns no final block separator; give each block a newline.
    markdown += serializer.serialize(doc.copy(Fragment.from(node))) + "\n";
    blocks.push({ mdFrom, mdTo: markdown.length });
  });

  return { markdown, blocks };
}

function createSerializer(options: Options): MarkdownSerializer {
  const { nodes, marks } = defaultMarkdownSerializer;

  const serializer = new MarkdownSerializer(
    {
      // Delegate ordinary blocks, inline formatting, and escaping to the library.
      // Unmapped nodes and marks keep its default strict behavior and throw.
      paragraph(state, node) {
        // Closing an empty block would separate a list marker from its first line of text.
        if (node.content.size === 0) return;

        if (
          node.childCount === 1 &&
          node.firstChild?.isText &&
          node.firstChild.marks.length === 0 &&
          /^\s+$/.test(node.textContent)
        ) {
          // Blank source lines disappear during parsing; entities retain literal whitespace.
          state.text(
            Array.from(node.textContent, (char) => `&#${char.codePointAt(0)};`).join(""),
            false,
          );
        } else {
          state.renderInline(node);
        }

        state.closeBlock(node);
      },
      heading: requireSerializer(nodes, "heading"),
      blockquote: requireSerializer(nodes, "blockquote"),
      text: requireSerializer(nodes, "text"),
      horizontalRule: requireSerializer(nodes, "horizontal_rule"),
      hardBreak: requireSerializer(nodes, "hard_break"),
      codeBlock(state, node) {
        const { language } = decodeCodeBlockAttrs(node.attrs);

        if (/[`\r\n]/.test(language)) {
          throw new Error("Code block language must be a string without backticks or newlines");
        }

        // A longer fence prevents backticks in the code from closing the block.
        // Render the body literally, preserving its whitespace rather than escaping it.
        const runs = node.textContent.match(/`+/g) ?? [];
        const fence = "`".repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
        state.write(`${fence}${language}\n`);
        state.text(node.textContent, false);
        state.write("\n");
        state.write(fence);
        state.closeBlock(node);
      },
      table(state, node) {
        checkMarkdownTable(node);
        const rows: string[] = [];
        node.forEach((row, _, index) => {
          const cells: string[] = [];
          row.forEach((cell) => {
            const markdown = serializer.serialize(cell);
            cells.push(markdown.replaceAll("|", "\\|"));
          });
          rows.push(`| ${cells.join(" | ")} |`);

          if (index === 0) {
            const delimiters: string[] = [];
            row.forEach((cell) => {
              const { align } = decodeTableCellAttrs(cell.attrs);
              const delimiter = { left: ":---", center: ":---:", right: "---:" };
              delimiters.push(align === null ? "---" : delimiter[align]);
            });
            rows.push(`| ${delimiters.join(" | ")} |`);
          }
        });
        state.text(rows.join("\n"), false);
        state.closeBlock(node);
      },
      list(state, node) {
        const { checked, kind, order } = decodeResolvedAppListAttrs(node.attrs);

        // Each FlatList node is one item. Its order was normalized above.
        const marker = kind === "ordered" ? `${String(order)}. ` : "- ";
        const task = kind === "task" ? `[${checked ? "x" : " "}] ` : "";
        // Only the first line gets the marker and checkbox. Continuation lines
        // indent by the list marker width, not by the checkbox text's width.
        state.wrapBlock(" ".repeat(marker.length), marker + task, node, () => {
          return state.renderContent(node);
        });
      },
      streamRef(state, node) {
        const attrs = StreamRefSpec.decodeAttrs(node.attrs);

        const label = StreamRefSpec.renderLabels(StreamRefSpec.labels(attrs)).replace(
          /[\r\n]+/g,
          " ",
        );

        const data = JSON.stringify({
          filter: attrs.filter,
          sort: attrs.sort === StreamSettings.defaultDisplay.sort ? undefined : attrs.sort,
          view: attrs.view === StreamSettings.defaultDisplay.view ? undefined : attrs.view,
        });

        // Keep the payload valid JSON. Escape Markdown delimiters, URL separators and
        // JSON escapes that Markdown would otherwise unescape before JSON.parse.
        const readable = data.replace(/\\["\\]|[<>&%/?#|]/g, (match) => {
          const code = match.charCodeAt(match.length - 1);

          return "\\u" + code.toString(16).padStart(4, "0");
        });

        state.text(`[${state.esc(label)}](<manotes://stream/${readable}>)`, false);
      },
      backlink(state, node) {
        const { id } = BacklinkSpec.decodeAttrs(node.attrs);
        const label = options.backlinkLabel?.(id) ?? id;

        state.text(`[${state.esc(label)}](manotes://record/${encodePathSegment(id)})`, false);
      },
    },
    {
      bold: requireSerializer(marks, "strong"),
      italic: requireSerializer(marks, "em"),
      code: requireSerializer(marks, "code"),
      link: requireSerializer(marks, "link"),
      // The library handles nesting and whitespace around our strike delimiters.
      strike: { open: "~~", close: "~~", mixable: true, expelEnclosingWhitespace: true },
    },
    { hardBreakNodeName: "hardBreak", escapeExtraCharacters: /</g },
  );

  return serializer;
}

// encodeURIComponent leaves punctuation that can interfere with Markdown link syntax.
function encodePathSegment(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16)}`,
  );
}

// Library maps have arbitrary string keys. Check lookups instead of asserting
// that an entry exists, so a missing mapping fails at serializer construction.
function requireSerializer<T>(serializers: Readonly<Record<string, T>>, name: string): T {
  const serializer = serializers[name];

  if (serializer === undefined) throw new Error(`Missing Markdown serializer: ${name}`);

  return serializer;
}

export * as MdSerialize from "./serialize.ts";
