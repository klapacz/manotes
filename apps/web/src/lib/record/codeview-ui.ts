import * as Api from "@manotes/api";
import * as Model from "@manotes/model";
import * as Icons from "../../components/icons";
import { Match, Record, Schema } from "effect";
import type { Accessor } from "solid-js";

const LinkTarget = Schema.TaggedUnion({
  record: { id: Model.RecordId, symbol: Schema.optional(Schema.NonEmptyString) },
  stream: Api.StreamRefOptions.fields,
});

export const icons = Record.keys(Icons);

export function widgets<S extends Schema.Top>(children: S) {
  const cell = {
    content: children,
    variant: Schema.optional(Schema.Literal("muted")),
    colSpan: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
    align: Schema.optional(Schema.Literals(["left", "center", "right"])),
  };

  return Schema.TaggedUnion({
    region: { id: Schema.Number },
    text: { text: Schema.String },
    link: { target: LinkTarget, variant: Schema.Literals(["muted", "emphasized", "primary"]) },
    editor: { id: Model.RecordId },
    icon: { name: Schema.Literals(icons) },
    picker: {
      label: Schema.NonEmptyString,
      value: Schema.String,
      options: Schema.NonEmptyArray(
        Schema.Struct({
          label: Schema.NonEmptyString,
          value: Schema.NonEmptyString,
          action: Schema.Number,
        }),
      ),
    },
    button: {
      content: children,
      action: Schema.Number,
      variant: Schema.optional(Schema.Literals(["default", "outline", "ghost"])),
      ariaLabel: Schema.optional(Schema.String),
    },
    surface: { header: children, content: children },
    stack: {
      content: children,
      gap: Schema.optional(Schema.Literals(["sm", "md", "lg"])),
    },
    fields: {
      entries: Schema.Array(Schema.Struct({ term: Schema.String, details: children })),
    },
    table: { content: children },
    thead: { content: children },
    tbody: { content: children },
    tr: { content: children },
    th: cell,
    td: cell,
  });
}

export const Widget = widgets(Schema.Array(Schema.Int));

type Input = typeof Widget.Type;

export type Component<N> = ReturnType<typeof widgets<Schema.Schema<readonly N[]>>>["Type"];

export type Renderer<N> = (
  props: Component<N>,
  click: (id: number) => void,
  region: (id: number) => Accessor<readonly N[]>,
) => N;

const decodeWidget = Schema.decodeUnknownSync(Widget);

const decodeHandles = Schema.decodeUnknownSync(Schema.Array(Schema.Int));

// Handles are local to a single render. Consume each once so a script cannot
// attach one control twice or retain a native subtree across renders.
export function arena<N>(build: (widget: Component<N>) => N) {
  const handles = new Map<number, N>();
  let next = 0;

  function put(component: N) {
    const id = next++;
    handles.set(id, component);

    return id;
  }

  function take(ids: readonly number[]) {
    return ids.map((id) => {
      const component = handles.get(id);

      if (component === undefined) throw new Error("Invalid Codeview child.");
      handles.delete(id);

      return component;
    });
  }

  function construct(input: Input): Component<N> {
    return Match.value(input).pipe(
      Match.tag("surface", (surface) => ({
        ...surface,
        header: take(surface.header),
        content: take(surface.content),
      })),
      Match.tag("fields", (fields) => ({
        ...fields,
        entries: fields.entries.map((entry) => ({
          term: entry.term,
          details: take(entry.details),
        })),
      })),
      Match.tag("button", "stack", "table", "thead", "tbody", "tr", "th", "td", (element) => ({
        ...element,
        content: take(element.content),
      })),
      Match.tag("region", "text", "link", "editor", "icon", "picker", (leaf) => leaf),
      Match.exhaustive,
    );
  }

  return {
    put,
    node: (input: Parameters<typeof decodeWidget>[0]) => put(build(construct(decodeWidget(input)))),
    finish: (ids: Parameters<typeof decodeHandles>[0]) => take(decodeHandles(ids)),
  };
}
