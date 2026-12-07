import { Array, Data, pipe, Record, Schema } from "effect";
import type { ProseMirrorNode } from "prosekit/pm/model";
import { AttrsSchema } from "../attrs.schema";
import { BuiltinAttrs } from "../builtin-attrs";
import { RecordSchema } from "../record.schema";
import { RecordFormat } from "./format";

export type ProjectedProp = {
  readonly path: readonly RecordSchema.Id[];
  readonly propId: RecordSchema.Id;
  readonly value: AttrsSchema.PropVal;
};

export type ProjectedExpect = {
  readonly propId: RecordSchema.Id;
  readonly value: AttrsSchema.RuleExpectation;
};

export type RecordSnapshotAttrs = {
  readonly tag: AttrsSchema.RecordTag;
  readonly props: readonly ProjectedProp[];
  readonly prop_type: AttrsSchema.PropValTag | null;
  readonly prop_default: AttrsSchema.PropVal | null;
  readonly prop_targets: AttrsSchema.TargetFilter | null;
  readonly owned_type: "enum_option" | null;
  readonly owned_parent: RecordSchema.Id | null;
  readonly rule_storage: AttrsSchema.RuleStorage | null;
  readonly rule_targets: AttrsSchema.TargetFilter | null;
  readonly rule_expects: readonly ProjectedExpect[];
  readonly preset_filter: AttrsSchema.Filter | null;
  readonly preset_default: boolean;
};

export type RecordSnapshot = {
  readonly doc: ProseMirrorNode;
  readonly date: string | null;
  readonly attrs: RecordSnapshotAttrs;
};

export type FieldLabel = Data.TaggedEnum<{
  text: { readonly text: string };
  prop: { readonly path: readonly RecordSchema.Id[]; readonly propId: RecordSchema.Id };
  ruleExpect: { readonly propId: RecordSchema.Id };
}>;

export const makeFieldLabel = Data.taggedEnum<FieldLabel>();

export const FieldValue = Schema.TaggedUnion({
  text: { text: Schema.String },
  date: { date: Schema.String },
  propVal: { value: AttrsSchema.PropVal },
  filter: { filter: AttrsSchema.Filter },
  record: { id: RecordSchema.Id },
});

export type FieldValue = typeof FieldValue.Type;

export const makeFieldValue = Data.taggedEnum<FieldValue>();

const fieldValueEquals = Schema.toEquivalence(Schema.NullOr(FieldValue));

export type SnapshotField = {
  readonly key: string;
  readonly label: FieldLabel;
  readonly value: FieldValue;
  /** Participates in diffs (e.g. Note -> Rule) but stays hidden on initial snapshots. */
  readonly implicit: boolean;
};

export type FieldChange = {
  readonly key: string;
  readonly label: FieldLabel;
  readonly before: FieldValue | null;
  readonly after: FieldValue | null;
};

type ScalarAttrKey = Exclude<keyof RecordSnapshotAttrs, "props" | "rule_expects">;

type ScalarEntry = {
  readonly label: string;
  readonly value: FieldValue;
  readonly implicit?: boolean;
};

type ScalarSpec = (attrs: RecordSnapshotAttrs) => ScalarEntry | null;

// Every scalar key on RecordSnapshotAttrs must be accounted for here.
const scalarSpecs = {
  tag: (attrs) => ({
    label: "Type",
    value: makeFieldValue.text({ text: RecordFormat.kindLabel(attrs.tag) ?? "Note" }),
    implicit: attrs.tag === "note",
  }),
  prop_type: (attrs) => {
    if (!attrs.prop_type) return null;

    return {
      label: "Value kind",
      value: makeFieldValue.text({ text: RecordFormat.propTypeLabel(attrs.prop_type) }),
    };
  },
  prop_default: (attrs) => {
    if (!attrs.prop_default) return null;

    return { label: "Default value", value: makeFieldValue.propVal({ value: attrs.prop_default }) };
  },
  prop_targets: (attrs) => {
    if (!attrs.prop_targets) return null;

    return { label: "Target filter", value: makeFieldValue.filter({ filter: attrs.prop_targets }) };
  },
  owned_type: (attrs) => {
    if (!attrs.owned_type) return null;

    return { label: "Owned type", value: makeFieldValue.text({ text: "Enum option" }) };
  },
  owned_parent: (attrs) => {
    if (!attrs.owned_parent) return null;

    return { label: "Parent", value: makeFieldValue.record({ id: attrs.owned_parent }) };
  },
  rule_storage: (attrs) => {
    if (!attrs.rule_storage) return null;

    return {
      label: "Storage",
      value: makeFieldValue.text({ text: RecordFormat.ruleStorageLabel(attrs.rule_storage) }),
    };
  },
  rule_targets: (attrs) => {
    if (!attrs.rule_targets) return null;

    return { label: "Rule targets", value: makeFieldValue.filter({ filter: attrs.rule_targets }) };
  },
  preset_filter: (attrs) => {
    if (!attrs.preset_filter) return null;

    return {
      label: "Preset filter",
      value: makeFieldValue.filter({ filter: attrs.preset_filter }),
    };
  },
  preset_default: (attrs) => {
    if (attrs.tag !== "preset" && !attrs.preset_default) return null;

    return {
      label: "Default preset",
      value: makeFieldValue.text({ text: attrs.preset_default ? "On" : "Off" }),
    };
  },
} satisfies { readonly [K in ScalarAttrKey]: ScalarSpec };

export function snapshotFields(snapshot: RecordSnapshot): readonly SnapshotField[] {
  const dateFields: SnapshotField[] = snapshot.date
    ? [
        {
          key: "date",
          label: makeFieldLabel.text({ text: "Date" }),
          value: makeFieldValue.date({ date: snapshot.date }),
          implicit: false,
        },
      ]
    : [];

  const scalarFields = pipe(
    Record.collect(scalarSpecs, (key, spec) => {
      const entry: ScalarEntry | null = spec(snapshot.attrs);

      if (!entry) return [];

      return [
        {
          key,
          label: makeFieldLabel.text({ text: entry.label }),
          value: entry.value,
          implicit: Boolean(entry.implicit),
        },
      ];
    }),
    Array.flatten,
  );

  // Hidden top-level builtins already have dedicated fields above.
  const propFields = Array.flatMap(snapshot.attrs.props, (prop): readonly SnapshotField[] => {
    if (prop.path.length === 0 && BuiltinAttrs.isHiddenTopProp(prop.propId)) return [];

    return [
      {
        key: `prop:${propKey(prop)}`,
        label: makeFieldLabel.prop({ path: prop.path, propId: prop.propId }),
        value: makeFieldValue.propVal({ value: prop.value }),
        implicit: false,
      },
    ];
  });

  const expectFields = snapshot.attrs.rule_expects.map((expect): SnapshotField => ({
    key: `ruleExpect:${expect.propId}`,
    label: makeFieldLabel.ruleExpect({ propId: expect.propId }),
    value: makeFieldValue.text({ text: RecordFormat.ruleExpectationLabel(expect.value) }),
    implicit: false,
  }));

  return [...dateFields, ...scalarFields, ...propFields, ...expectFields];
}

export function visibleFields(snapshot: RecordSnapshot): readonly SnapshotField[] {
  return snapshotFields(snapshot).filter((field) => !field.implicit);
}

export function diffFields(before: RecordSnapshot, after: RecordSnapshot): readonly FieldChange[] {
  const beforeByKey = Record.fromIterableBy(snapshotFields(before), (field) => field.key);
  const afterByKey = Record.fromIterableBy(snapshotFields(after), (field) => field.key);
  const keys = Array.union(Record.keys(afterByKey), Record.keys(beforeByKey));

  return Array.flatMap(keys, (key) => {
    const prev = beforeByKey[key] ?? null;
    const next = afterByKey[key] ?? null;

    if (fieldValueEquals(prev?.value ?? null, next?.value ?? null)) return [];

    const sample = next ?? prev;

    if (!sample) return [];

    return [
      {
        key,
        label: sample.label,
        before: prev?.value ?? null,
        after: next?.value ?? null,
      },
    ];
  });
}

function propKey(prop: ProjectedProp): string {
  return prop.path.length > 0 ? `${prop.path.join("/")}:${prop.propId}` : prop.propId;
}
