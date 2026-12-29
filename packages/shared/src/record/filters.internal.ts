/**
 * Only the public API was checked. The implementation has not been carefully reviewed.
 * AI agents must notify the user of this review gap before working on this file.
 * @module
 */
import * as Model from "@manotes/model";
import { Array, Data, Equal, identity, Match, Option, Predicate, Result, Schema } from "effect";
import { BuiltinAttrs } from "../builtin-attrs";

export type Label = Data.TaggedEnum<{
  Literal: { val: string };
  Record: { id: Model.RecordId; val: (name: string) => string };
  Parts: { val: readonly Label[] };
  Value: { val: Model.PropValue };
}>;

export const Label = Data.taggedEnum<Label>();

export type DisplayLabel = string | Label;

export function renderLabel(
  label: DisplayLabel,
  recordName: (id: Model.RecordId) => string = identity,
): string {
  if (Predicate.isString(label)) return label;

  return Match.value(label).pipe(
    Match.tag("Literal", ({ val }) => val),
    Match.tag("Record", ({ id, val }) => {
      // TODO: Revisit resolving builtin and user-defined record names through the same path.
      return val(
        Option.match(BuiltinAttrs.find(id), {
          onNone: () => recordName(id),
          onSome: (def) => def.title ?? "Untitled property",
        }),
      );
    }),
    Match.tag("Parts", ({ val }) => {
      return Array.map(val, (part) => renderLabel(part, recordName)).join("");
    }),
    Match.tag("Value", ({ val }) => {
      return Match.value(val).pipe(
        Match.tag("link", "enum", ({ val }) => {
          return renderLabel(Label.Record({ id: val, val: identity }), recordName);
        }),
        Match.tag("bool", ({ val }) => (val ? "True" : "False")),
        Match.tag("text", ({ val }) => (val === "" ? '""' : val)),
        Match.tag("number", ({ val }) => String(val)),
        Match.tag("date", ({ val }) => val),
        Match.exhaustive,
      );
    }),
    Match.exhaustive,
  );
}

export function labelRecords(label: DisplayLabel): readonly Model.RecordId[] {
  if (Predicate.isString(label)) return [];

  return Match.value(label).pipe(
    Match.tag("Literal", () => []),
    Match.tag("Record", ({ id }) => (Option.isSome(BuiltinAttrs.find(id)) ? [] : [id])),
    Match.tag("Parts", ({ val }) => Array.dedupe(Array.flatMap(val, labelRecords))),
    Match.tag("Value", ({ val }) => {
      return Match.value(val).pipe(
        Match.tag("link", "enum", ({ val }) => {
          return labelRecords(Label.Record({ id: val, val: identity }));
        }),
        Match.orElse(() => []),
      );
    }),
    Match.exhaustive,
  );
}

export type PickerValue = string | number | boolean | undefined;

export type ChoiceIcon = "set" | "unset" | "valid" | "invalid";

export type ChoiceItem<Raw = PickerValue> = {
  readonly label: string;
  readonly value: Raw;
  readonly icon?: ChoiceIcon;
};

export type ChoiceGroup<Raw = PickerValue> = {
  readonly label: string;
  readonly choices: readonly ChoiceItem<Raw>[];
};

type FilterValue = Model.FilterCmp[2];

type PickerKind = Data.TaggedEnum<{
  Text: {};
  Number: {};
  Date: {};
  Record: { filter: Model.TargetFilter };
  Choices: {
    groups: readonly ChoiceGroup[];
    getLabel: (raw: PickerValue) => Option.Option<Label>;
  };
}>;

const pickerKind = Data.taggedEnum<PickerKind>();

type PickerOptions = { label: DisplayLabel; defaultValue?: PickerValue };

export type Picker<Value = FilterValue> = PickerKind &
  PickerOptions & {
    map: (raw: PickerValue) => Option.Option<Value>;
    unmap: (value: FilterValue) => Option.Option<PickerValue>;
  };

type Adapt<Raw extends PickerValue, Value> = {
  map: (raw: Raw) => Value;
  unmap: (value: FilterValue) => Option.Option<Raw>;
};

export const Picker = {
  Text: scalarPicker(pickerKind.Text(), Schema.String),
  Number: scalarPicker(pickerKind.Number(), Schema.Finite),
  Date: scalarPicker(pickerKind.Date(), Model.PlainDateString),
  Record: recordPicker,
  Choices: choicesPicker,
};

type EntryPicker = PickerKind & PickerOptions;

type EntryFields = {
  select: (raw: PickerValue) => Option.Option<Model.FilterExpr>;
  getLabel: (expression: Model.FilterExpr) => Option.Option<Label>;
  selection: (expression: Model.FilterExpr) => Option.Option<PickerValue>;
};

export type Comparison = EntryFields & { readonly _tag: "Comparison"; picker: EntryPicker };

export type Named = EntryFields & { readonly _tag: "Named"; family?: symbol; picker?: EntryPicker };

export type Definition = Comparison | Named;

const entryTag = Data.taggedEnum<Data.TaggedEnum<{ Comparison: {}; Named: {} }>>();

type Pattern = Match.Types.PatternBase<Model.FilterCmp>;

export function comparison<Value, Cmp extends Model.FilterCmp>(opts: {
  when: Pattern;
  make: (value: Value) => Cmp;
  getLabel?: (cmp: Cmp) => Label;
  getValue?: (cmp: Cmp) => FilterValue;
  picker: Picker<Value>;
}) {
  const match = (expression: Model.FilterExpr): Option.Option<Cmp> => {
    const matched = Match.value(expression).pipe(
      Match.tag("cmp", ({ val }) => {
        return Match.value(val).pipe(Match.when(opts.when, identity), Match.option);
      }),
      Match.orElse(() => Option.none()),
    );

    // SAFETY: The registration's when pattern describes the tuple returned by make.
    return matched as Option.Option<Cmp>;
  };

  const make = (value: Value) => Model.makeFilterExpr.cmp({ val: opts.make(value) });

  const selection = (expression: Model.FilterExpr) => {
    return Option.flatMap(match(expression), (cmp) => {
      return opts.picker.unmap(opts.getValue ? opts.getValue(cmp) : cmp[2]);
    });
  };

  return {
    ...entryTag.Comparison(),
    picker: opts.picker,
    make,
    select: (raw: PickerValue) => {
      return Option.map(opts.picker.map(raw), make);
    },
    getLabel: (expression: Model.FilterExpr) => {
      if (opts.getLabel) return Option.map(match(expression), opts.getLabel);

      return Predicate.isTagged(opts.picker, "Choices")
        ? Option.flatMap(selection(expression), opts.picker.getLabel)
        : Option.none();
    },
    selection,
  };
}

export function family(label: string): symbol {
  return Symbol(label);
}

export function named<const Expr extends Model.FilterExpr>(opts: {
  family?: symbol;
  expression: Expr;
  getLabel: () => Label;
}) {
  const match = (expression: Model.FilterExpr) => {
    return Equal.equals(expression, opts.expression)
      ? Result.succeed(undefined)
      : Result.fail(expression);
  };

  return {
    ...entryTag.Named(),
    family: opts.family,
    make: () => opts.expression,
    match,
    select: () => Option.some(opts.expression),
    getLabel: (expression: Model.FilterExpr) => {
      return Option.map(Result.getSuccess(match(expression)), opts.getLabel);
    },
    selection: (expression: Model.FilterExpr) => Result.getSuccess(match(expression)),
  };
}

export function namedWithPicker<Value extends FilterValue>(opts: {
  family?: symbol;
  make: (value: Value) => Model.TargetFilterExpr;
  match: (expression: Model.FilterExpr) => Result.Result<Value, Model.FilterExpr>;
  getLabel: (value: Value) => Label;
  picker: Picker<Value>;
}) {
  return {
    ...entryTag.Named(),
    family: opts.family,
    picker: opts.picker,
    make: opts.make,
    match: opts.match,
    select: (raw: PickerValue) => Option.map(opts.picker.map(raw), opts.make),
    getLabel: (expression: Model.FilterExpr) => {
      return Option.map(Result.getSuccess(opts.match(expression)), opts.getLabel);
    },
    selection: (expression: Model.FilterExpr) => {
      return Option.flatMap(Result.getSuccess(opts.match(expression)), opts.picker.unmap);
    },
  };
}

export type Group = {
  label: DisplayLabel;
  entries: readonly Definition[];
  propertyId?: Model.RecordId;
};

export function group(opts: Group): Group {
  return opts;
}

export function create(opts: { groups: readonly Group[]; aliases: readonly Named[] }) {
  const entries = Array.flatMap(opts.groups, (group) => group.entries);

  const cmp = Array.filterMap(
    entries,
    Match.type<Definition>().pipe(
      Match.tag("Comparison", (entry) => entry),
      Match.result,
    ),
  );

  const named = [
    ...opts.aliases,
    ...Array.filterMap(
      entries,
      Match.type<Definition>().pipe(
        Match.tag("Named", (entry) => entry),
        Match.result,
      ),
    ),
  ];

  const labels = [...named, ...cmp];

  const getLabel = (expression: Model.FilterExpr): Option.Option<Label> => {
    const label = Array.findFirst(labels, (entry) => entry.getLabel(expression));

    if (Option.isSome(label) || !Predicate.isTagged(expression, "not")) return label;

    return Option.map(getLabel(expression.val), (inner) => {
      return Label.Parts({ val: [Label.Literal({ val: "NOT " }), inner] });
    });
  };

  const family = (expression: Model.FilterExpr) => {
    return Array.findFirst(named, (entry) => {
      return entry.family !== undefined && Option.isSome(entry.selection(expression));
    });
  };

  const matches = (left: Model.FilterExpr, right: Model.FilterExpr) => {
    if (Predicate.isTagged(left, "cmp") && Predicate.isTagged(right, "cmp")) {
      return Equal.equals(left.val[0], right.val[0]) && left.val[1] === right.val[1];
    }

    const a = family(left);
    const b = family(right);

    return Option.isSome(a) && Option.isSome(b) && a.value.family === b.value.family;
  };

  return {
    groups: opts.groups,
    cmp,
    named,
    getLabel,
    findGroup: (expression: Model.FilterExpr) => {
      const { expression: inner } = splitNegation(expression);

      return Array.findFirst(opts.groups, (group) => {
        return group.entries.some((entry) => Option.isSome(entry.selection(inner)));
      });
    },
    setExpression: (
      siblings: Model.Filter,
      next: Model.FilterExpr,
      operator: "and" | "or",
    ): Model.Filter => {
      if (operator === "or") return Array.append(siblings, next);

      const first = Array.findFirstIndex(siblings, (sibling) => matches(sibling, next));

      return Option.match(first, {
        onNone: () => Array.append(siblings, next),
        onSome: (index) => {
          return Array.flatMap(siblings, (sibling, i) => {
            return i === index ? [next] : matches(sibling, next) ? [] : [sibling];
          });
        },
      });
    },
  };
}

export type Registry = ReturnType<typeof create>;

// NOT belongs to the same editor row as its operand and consumes no path index.
export function splitNegation(input: Model.FilterExpr) {
  let expression = input;
  let negated = false;

  while (Predicate.isTagged(expression, "not")) {
    negated = !negated;
    expression = expression.val;
  }

  return { expression, negated };
}

export function negate(expression: Model.FilterExpr): Model.FilterExpr {
  if (Predicate.isTagged(expression, "not")) return expression.val;

  return Model.makeFilterExpr.not({ val: expression });
}

// Restore the implicit root AND so toggling twice still matches the saved stream.
export function negateRoot(filter: Model.Filter): Model.Filter {
  const [first] = filter;

  if (!first || filter.length > 1) return [negate(Model.makeFilterExpr.and({ val: filter }))];

  const next = negate(first);

  return Predicate.isTagged(next, "and") ? next.val : [next];
}

export function updateGroup(
  filter: Model.Filter,
  path: readonly number[],
  update: (children: Model.Filter) => Model.Filter,
): Model.Filter {
  const [index, ...rest] = path;

  if (index === undefined) return update(filter);

  return Array.map(filter, (row, position) => {
    if (position !== index) return row;
    const { expression, negated } = splitNegation(row);

    if (Predicate.isTagged(expression, "cmp")) return row;

    const children = updateGroup(expression.val, rest, update);
    const group = Model.makeFilterExpr[expression._tag]({ val: children });

    return negated ? negate(group) : group;
  });
}

export function removeExpression(filter: Model.Filter, path: readonly number[]): Model.Filter {
  const [index, ...rest] = path;

  return Array.flatMap(filter, (row, position) => {
    if (position !== index) return [row];

    if (!rest.length) return [];

    const { expression, negated } = splitNegation(row);

    if (Predicate.isTagged(expression, "cmp")) return [row];
    const children = removeExpression(expression.val, rest);

    if (children.length < 2) return negated ? Array.map(children, negate) : children;
    const group = Model.makeFilterExpr[expression._tag]({ val: children });

    return [negated ? negate(group) : group];
  });
}

function scalarPicker<Raw extends PickerValue, Encoded>(
  kind: PickerKind,
  schema: Schema.Codec<Raw, Encoded>,
) {
  return <Value>(opts: PickerOptions & Adapt<Raw, Value>): Picker<Value> => {
    const decode = Schema.decodeUnknownOption(schema);

    return {
      ...kind,
      ...opts,
      map: (raw: PickerValue) => Option.map(decode(raw), opts.map),
      unmap: (value: FilterValue) => Option.flatMap(opts.unmap(value), decode),
    };
  };
}

function recordPicker<Value>(
  opts: PickerOptions & { filter: Model.TargetFilter } & Adapt<Model.RecordId, Value>,
): Picker<Value> {
  const decode = Schema.decodeUnknownOption(Model.RecordId);

  return {
    ...pickerKind.Record({ filter: opts.filter }),
    ...opts,
    map: (raw: PickerValue) => Option.map(decode(raw), opts.map),
    unmap: (value: FilterValue) => Option.flatMap(opts.unmap(value), decode),
  };
}

type Choices<Raw> = {
  groups: readonly ChoiceGroup<Raw>[];
};

function choicesPicker<Raw extends PickerValue, Value = Raw>(
  opts: PickerOptions & Choices<Raw> & Adapt<Raw, Value>,
): Picker<Value> {
  const choices = Array.flatMap(opts.groups, (group) => group.choices);

  const find = (raw: PickerValue) => {
    return Array.findFirst(choices, (choice) => Equal.equals(choice.value, raw));
  };

  return {
    ...pickerKind.Choices({
      groups: opts.groups,
      getLabel: (raw) => Option.map(find(raw), (choice) => Label.Literal({ val: choice.label })),
    }),
    ...opts,
    map: (raw: PickerValue) => Option.map(find(raw), (choice) => opts.map(choice.value)),
    unmap: (value: FilterValue) => {
      return Option.flatMap(opts.unmap(value), (raw) => {
        return Option.map(find(raw), (choice) => choice.value);
      });
    },
  };
}
