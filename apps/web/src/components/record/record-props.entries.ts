import type * as Model from "@manotes/model";
import { Attrs } from "@manotes/shared/attrs.service";
import { RuleProps } from "@manotes/shared/rule-props";
import { Data, Option, Record, pipe } from "effect";
import { Atom, AsyncResult } from "effect/reactivity";
import { BranchRt } from "../../lib/branch-rt";
import { LivePropsAtom } from "../../lib/live-props.atom";

export type Selection = Data.TaggedEnum<{
  Top: { readonly propId: Model.RecordId };
  Rule: { readonly ruleId: Model.RecordId; readonly propId: Model.RecordId };
}>;

export const Selection = Data.taggedEnum<Selection>();

export type Entry = RuleProps.Prop & {
  readonly group: RuleProps.EditorGroup;
};

export const byRecord = BranchRt.bind(() => {
  return Atom.family((recordId: Model.RecordId) => {
    return Atom.map(LivePropsAtom.byRecord()(recordId), (result) => {
      return AsyncResult.map(result, ({ groups, defs }) => {
        return includeUnusedDefs({ groups, defs, recordId });
      });
    });
  });
});

export function includeUnusedDefs(opts: {
  readonly groups: RuleProps.EditorGroups;
  readonly defs: Attrs.Defs;
  readonly recordId: Model.RecordId;
}) {
  const additional = pipe(
    opts.defs,
    // Offer unused definitions, excluding the record's own definition.
    Record.filter((def) => {
      return def.id !== opts.recordId && !Record.has(opts.groups.top.props, def.id);
    }),
    Record.map((def) => {
      return {
        propId: def.id,
        def: Option.some(def),
        expectation: Option.none<Model.RuleExpectation>(),
        value: Attrs.ValueState.Unset(),
      };
    }),
  );

  return {
    top: RuleProps.EditorGroup.Top({
      props: Record.union(opts.groups.top.props, additional, (existing) => existing),
    }),
    groups: opts.groups.groups,
  };
}

export function entries(group: RuleProps.EditorGroup): readonly Entry[] {
  return Record.collect(group.props, (_, prop) => ({ ...prop, group }));
}

export function selection(entry: Entry) {
  return RuleProps.EditorGroup.$match(entry.group, {
    Top: () => Selection.Top({ propId: entry.propId }),
    Rule: ({ ruleId }) => Selection.Rule({ ruleId, propId: entry.propId }),
  });
}

export function label(prop: RuleProps.Prop) {
  return Option.match(prop.def, {
    onNone: () => "Unavailable property",
    onSome: (def) => def.title || "Untitled",
  });
}

export function find(opts: {
  readonly groups: RuleProps.EditorGroups;
  readonly selection: Selection;
}): Option.Option<Entry> {
  const group = Selection.$match(opts.selection, {
    Top: () => Option.some(opts.groups.top),
    Rule: ({ ruleId }) => Record.get(opts.groups.groups, ruleId),
  });

  return group.pipe(
    Option.flatMap((group) => {
      return Record.get(group.props, opts.selection.propId).pipe(
        Option.map((prop) => ({ ...prop, group })),
      );
    }),
  );
}

export * as RecordPropsEntries from "./record-props.entries";
