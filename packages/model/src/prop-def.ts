import { Record, Schema, Struct } from "effect";
import { PropType, PropValue, RecordId, TargetFilter } from "./attrs";

export const PropDefs = Struct.evolve(PropValue.cases, {
  text: (schema) => defSchema(schema),
  number: (schema) => defSchema(schema),
  bool: (schema) => defSchema(schema),
  date: (schema) => defSchema(schema),
  enum: (schema) => defSchema(schema),
  link: (schema) => {
    return defSchema(schema).mapFields((fields) => ({
      ...fields,
      prop_targets: Schema.NullOr(TargetFilter),
    }));
  },
});

function defSchema<const Tag extends PropType, const Value extends Schema.Constraint>(
  value: Schema.TaggedStruct<Tag, { readonly val: Value }>,
) {
  return Schema.Struct({
    id: RecordId,
    title: Schema.NullOr(Schema.String),
    prop_type: Schema.NullOr(PropType).pipe(Schema.decodeTo(value.fields._tag)),
    prop_default: Schema.NullOr(value),
  });
}

export const PropDef = Schema.Union(Record.values(PropDefs));

type DefByTag = {
  [K in PropType]: (typeof PropDefs)[K]["Type"];
};

export type PropDef<Tag extends PropType = PropType> = {
  [K in Tag]: DefByTag[K] & { readonly prop_type: K };
}[Tag];
