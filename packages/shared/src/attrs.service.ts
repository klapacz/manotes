import * as Model from "@manotes/model";
import {
  Context,
  Data,
  Effect,
  Layer,
  Match,
  Option,
  Predicate,
  Queue,
  Record,
  Result,
  Schema,
  Stream,
  pipe,
} from "effect";
import * as Y from "yjs";
import { BuiltinAttrs } from "./builtin-attrs";
import { AttrsSchema } from "./attrs.schema";
import { RecordDoc } from "./record/doc";
import { YSchema } from "./y-schema";
import { EffectOption } from "./effect/effect-option";
import { LibOption } from "./effect/option";
import { EffectStream } from "./effect/stream";
import { PropValidation } from "./prop-validation";

export type ValueState<V, I = V> = Data.TaggedEnum<{
  Unset: {};
  Valid: { readonly value: V };
  Invalid: { readonly value?: I };
}>;

export const ValueState = Data.taggedEnum<ValueStateCases>();

interface ValueStateCases extends Data.TaggedEnum.WithGenerics<2> {
  readonly taggedEnum: ValueState<this["A"], this["B"]>;
}

type ValByTag = {
  [K in Model.PropType]: (typeof Model.PropValue.cases)[K]["Type"];
};

export type Entry<Tag extends Model.PropType = Model.PropType> = {
  [K in Tag]: {
    readonly def: Model.PropDef<K>;
    readonly value: ValueState<ValByTag[K], Model.PropValue>;
  };
}[Tag];

export type Defs = Readonly<Record<Model.RecordId, Model.PropDef>>;

type SavedValues = {
  readonly top: Readonly<Record<Model.RecordId, Model.PropValue>>;
  readonly groups: Readonly<
    Record<Model.RecordId, Readonly<Record<Model.RecordId, Model.PropValue>>>
  >;
};

export class Service extends Context.Service<Service>()("Attrs.Service", {
  make: Effect.sync(() => ({
    initializeFile,
    initializeProp,
    initializeEnumOption,
    initializeRule,
    initializePreset,
    initializeClient,
    setClientAccess,
    setPresetFilter,
    setPresetDefault,
    setRuleStorage,
    setRuleTargets,
    setRuleExpectation,
    clearRuleExpectation,
    watch,
    watchProps,
    watchGroups,
    setProp,
    clearProp,
    setGroupProp,
    clearGroupProp,
    setPropType,
    setPropDefault,
    clearPropDefault,
    setPropTargets,
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}

export class SelfAssignmentError extends Data.TaggedError("Attrs.SelfAssignmentError")<{
  readonly propId: Model.RecordId;
}> {}

function watch(opts: { readonly doc: Y.Doc }) {
  const { attrs } = RecordDoc.fromDoc(opts);

  return changes(opts.doc).pipe(
    Stream.mapEffect(() => {
      return YSchema.exportLoose(attrs).pipe(Effect.map((attrs) => ({ doc: opts.doc, attrs })));
    }),
  );
}

function watchProps<E, R>(opts: {
  readonly doc: Y.Doc;
  readonly defs: Stream.Stream<readonly Model.PropDef[], E, R>;
}) {
  const { attrs } = RecordDoc.fromDoc({ doc: opts.doc });

  return Stream.zipLatestWith(opts.defs, changes(opts.doc), (defs) => defs).pipe(
    Stream.mapEffect((defs) => {
      return Effect.gen(function* () {
        const props = yield* attrs.pipe(YSchema.findMap("props"));

        return yield* Effect.forEach(defs, (def) => readEntry({ props, def }));
      });
    }),
  );
}

function watchGroups<E, R>(opts: {
  readonly doc: Y.Doc;
  readonly defs: Stream.Stream<Defs, E, R>;
}) {
  const { attrs } = RecordDoc.fromDoc({ doc: opts.doc });

  // Re-read saved data when definitions or any nested attrs value change.
  return Stream.zipLatestWith(opts.defs, changes(opts.doc), (defs) => defs).pipe(
    Stream.mapEffect((defs) => {
      return readGroups({ attrs }).pipe(Effect.map((saved) => ({ saved, defs })));
    }),
    // Replace scope subscriptions using the newly read values and definitions.
    Stream.switchMap(({ saved, defs }) => {
      return watchSavedGroups({ saved, defs }).pipe(Stream.map((saved) => ({ saved, defs })));
    }),
  );
}

const readGroups = Effect.fn("Attrs.readGroups")(function* (opts: {
  readonly attrs: YSchema.Cursor<AttrsSchema.Attrs, typeof AttrsSchema.Attrs>;
}) {
  const [groups, top] = yield* opts.attrs.pipe(
    YSchema.exportLoose,
    Effect.map((attrs) => attrs.props ?? {}),
    Effect.map(Record.filter(Predicate.isNotUndefined)),
    // Split scalar values from saved rule groups through the existing loose schema.
    Effect.map(
      Record.partition((value: Model.PropValue | AttrsSchema.PropGroup) => {
        return Match.value(value).pipe(
          Match.tag("group", (group) => Result.succeed(group)),
          Match.orElse((value) => Result.fail(value)),
        );
      }),
    ),
  );

  return { top, groups: Record.map(groups, (group) => group.props) };
});

function watchSavedGroups(opts: { readonly saved: SavedValues; readonly defs: Defs }) {
  return EffectStream.zipLatestRecord({
    top: watchSavedProps({ props: opts.saved.top, defs: opts.defs }),
    groups: pipe(
      opts.saved.groups,
      Record.map((props) => watchSavedProps({ props, defs: opts.defs })),
      EffectStream.zipLatestRecord,
    ),
  });
}

function watchSavedProps(opts: {
  readonly props: Readonly<Record<Model.RecordId, Model.PropValue>>;
  readonly defs: Defs;
}) {
  return pipe(
    opts.props,
    // Build validation streams under the same prop IDs as the saved values.
    Record.map((value, propId) => watchProp({ value, def: Record.get(opts.defs, propId) })),
    EffectStream.zipLatestRecord,
  );
}

export function watchProp(opts: {
  readonly value: Model.PropValue;
  readonly def: Option.Option<Model.PropDef>;
}) {
  return Match.value(opts.def).pipe(
    // Preserve a supported value when its definition is unavailable.
    Match.tag("None", () => Stream.succeed(ValueState.Invalid({ value: opts.value }))),
    Match.tag("Some", ({ value: def }) => {
      return Stream.fromEffect(validateValueType({ value: opts.value, def })).pipe(
        Stream.flatMap((state) => {
          return Match.value(def).pipe(
            Match.when({ prop_type: "link" }, (def) => {
              return PropValidation.watch({ state, targets: def.prop_targets ?? undefined });
            }),
            Match.orElse(() => Stream.succeed(state)),
          );
        }),
      );
    }),
    Match.exhaustive,
  );
}

function changes(doc: Y.Doc) {
  const map = doc.getMap("attrs");

  return Stream.callback<void>((queue) => {
    const emit = () => Queue.offerUnsafe(queue, undefined);

    return Effect.acquireRelease(
      Effect.sync(() => {
        map.observeDeep(emit);
        emit();
      }),
      () => Effect.sync(() => map.unobserveDeep(emit)).pipe(Effect.andThen(Queue.end(queue))),
    );
  });
}

const readEntry = Effect.fn("Attrs.readEntry")(function* <K extends Model.PropType>(opts: {
  readonly props: Option.Option<
    YSchema.Cursor<typeof AttrsSchema.Props.Type, typeof AttrsSchema.Props>
  >;
  readonly def: Model.PropDef<K>;
}): Effect.fn.Return<Entry<K>> {
  const state: ValueState<ValByTag[K], Model.PropValue> = yield* opts.props.pipe(
    LibOption.mapEffect(YSchema.find({ id: opts.def.id })),
    Effect.map(Option.flatten),
    EffectOption.traverse((selection) => {
      if (Predicate.isTagged(selection.value, "group")) {
        return Effect.succeed(ValueState.Invalid<never, Model.PropValue>({}));
      }

      return validateValueType({ value: selection.value, def: opts.def });
    }),
    Effect.map(Option.getOrElse(() => ValueState.Unset())),
    Effect.catchTag("YSchemaError", () => {
      return Effect.succeed(ValueState.Invalid<never, Model.PropValue>({}));
    }),
  );

  return { def: opts.def, value: state } satisfies Entry<K>;
});

const validateValueType = Effect.fn("Attrs.validateValueType")(function* <
  K extends Model.PropType,
>(opts: { readonly value: Model.PropValue; readonly def: Model.PropDef<K> }) {
  const decode = Schema.decodeEffect(getPropValSchema(opts.def.prop_type));

  return yield* decode(opts.value).pipe(
    Effect.map((value) => ValueState.Valid({ value })),
    // Keep supported values that no longer match their definition's type.
    Effect.catchTag("SchemaError", () => Effect.succeed(ValueState.Invalid({ value: opts.value }))),
  );
});

const getPropValSchema = <K extends Model.PropType>(prop_type: K) => {
  const cases: {
    readonly [Tag in Model.PropType]: Schema.ConstraintDecoder<ValByTag[Tag]>;
  } = Model.PropValue.cases;

  const schema: Schema.ConstraintDecoder<ValByTag[K]> = cases[prop_type];

  return schema;
};

const setProp = Effect.fn("Attrs.setProp")(function* (opts: {
  readonly doc: Y.Doc;
  readonly recordId: Model.RecordId;
  readonly propId: Model.RecordId;
  readonly value: Model.PropValue;
}) {
  if (opts.recordId === opts.propId) {
    return yield* Effect.fail(new SelfAssignmentError({ propId: opts.propId }));
  }

  const { attrs } = RecordDoc.fromDoc({ doc: opts.doc });
  const props = yield* attrs.pipe(YSchema.upsertMap("props"));
  yield* props.pipe(YSchema.set({ id: opts.propId }, opts.value));
});

const clearProp = Effect.fn("Attrs.clearProp")(function* (opts: {
  readonly doc: Y.Doc;
  readonly propId: Model.RecordId;
}) {
  const { attrs } = RecordDoc.fromDoc({ doc: opts.doc });
  const props = yield* attrs.pipe(YSchema.findMap("props"));

  if (Option.isSome(props)) yield* props.value.pipe(YSchema.clear({ id: opts.propId }));
});

const setGroupProp = Effect.fn("Attrs.setGroupProp")(function* (opts: {
  readonly doc: Y.Doc;
  readonly recordId: Model.RecordId;
  readonly ruleId: Model.RecordId;
  readonly propId: Model.RecordId;
  readonly value: Model.PropValue;
}) {
  if (opts.recordId === opts.propId) {
    return yield* Effect.fail(new SelfAssignmentError({ propId: opts.propId }));
  }

  const { attrs } = RecordDoc.fromDoc({ doc: opts.doc });
  const props = yield* attrs.pipe(YSchema.upsertMap("props"));

  // Fails if this key already holds a scalar.
  const group = yield* props.pipe(YSchema.upsertMap({ id: opts.ruleId }));
  const tagged = yield* group.pipe(YSchema.upsert("_tag", "group"));
  const values = yield* tagged.pipe(YSchema.upsertMap("props"));

  yield* values.pipe(YSchema.set({ propId: opts.propId }, opts.value));
});

const clearGroupProp = Effect.fn("Attrs.clearGroupProp")(function* (opts: {
  readonly doc: Y.Doc;
  readonly ruleId: Model.RecordId;
  readonly propId: Model.RecordId;
}) {
  const { attrs } = RecordDoc.fromDoc({ doc: opts.doc });
  const props = yield* attrs.pipe(YSchema.findMap("props"));

  if (Option.isNone(props)) return;

  const group = yield* props.value.pipe(YSchema.findMap({ id: opts.ruleId }));

  if (Option.isNone(group)) return;

  const values = yield* group.value.pipe(YSchema.findMap("props"));

  if (Option.isNone(values)) return;

  yield* values.value.pipe(YSchema.clear({ propId: opts.propId }));
});

const initializeFile = Effect.fn("Attrs.initializeFile")(function* (opts: {
  readonly doc: Y.Doc;
  readonly recordId: Model.RecordId;
  readonly extension: string | undefined;
}) {
  const { attrs } = RecordDoc.fromDoc({ doc: opts.doc });
  yield* attrs.pipe(YSchema.set("_tag", "file"));

  if (!opts.extension) return;

  yield* setProp({
    doc: opts.doc,
    recordId: opts.recordId,
    propId: BuiltinAttrs.extId,
    value: Model.PropValue.cases.text.make({ val: opts.extension }),
  });
});

const initializeProp = Effect.fn("Attrs.initializeProp")(function* (opts: {
  readonly doc: Y.Doc;
  readonly type?: Model.PropType;
  readonly defaultValue?: Model.PropValue | undefined;
}) {
  const { attrs } = RecordDoc.fromDoc({ doc: opts.doc });
  const prop = yield* attrs.pipe(YSchema.set("_tag", "prop"));
  yield* prop.pipe(YSchema.set("prop_type", opts.type ?? opts.defaultValue?._tag ?? "bool"));

  if (opts.defaultValue !== undefined) {
    yield* prop.pipe(YSchema.set("prop_default", opts.defaultValue));
  }

  yield* prop.pipe(YSchema.upsertMap("props"));
});

const initializeEnumOption = Effect.fn("Attrs.initializeEnumOption")(function* (opts: {
  readonly doc: Y.Doc;
  readonly enum_parent: Model.RecordId;
}) {
  const { attrs } = RecordDoc.fromDoc({ doc: opts.doc });
  const owned = yield* attrs.pipe(YSchema.set("_tag", "owned"));
  yield* owned.pipe(YSchema.set("owned_type", "enum_option"));
  yield* owned.pipe(YSchema.set("owned_parent", opts.enum_parent));
  yield* owned.pipe(YSchema.upsertMap("props"));
});

const setPropDefault = Effect.fn("Attrs.setPropDefault")(function* (opts: {
  readonly doc: Y.Doc;
  readonly value: Model.PropValue;
}) {
  const prop = yield* editablePropAttrs({ doc: opts.doc });
  yield* prop.pipe(YSchema.set("prop_default", opts.value));
});

const setPropType = Effect.fn("Attrs.setPropType")(function* (opts: {
  readonly doc: Y.Doc;
  readonly type: Model.PropType;
}) {
  const prop = yield* editablePropAttrs({ doc: opts.doc });
  // Changing the definition never converts or removes defaults or assignments.
  yield* prop.pipe(YSchema.set("prop_type", opts.type));
});

const clearPropDefault = Effect.fn("Attrs.clearPropDefault")(function* (opts: {
  readonly doc: Y.Doc;
}) {
  const prop = yield* editablePropAttrs(opts);
  yield* prop.pipe(YSchema.clear("prop_default"));
});

const setPropTargets = Effect.fn("Attrs.setPropTargets")(function* (opts: {
  readonly doc: Y.Doc;
  readonly targets: Model.TargetFilter | undefined;
}) {
  const prop = yield* editablePropAttrs({ doc: opts.doc });

  const link = yield* prop.pipe(
    YSchema.find("prop_type"),
    Effect.flatMap(Effect.fromOption),
    Effect.flatMap(YSchema.expect("link")),
  );

  if (opts.targets === undefined) return yield* link.pipe(YSchema.clear("prop_targets"));

  yield* link.pipe(YSchema.set("prop_targets", opts.targets));
});

const editablePropAttrs = Effect.fn("Attrs.editablePropAttrs")(function* (opts: {
  readonly doc: Y.Doc;
}) {
  const { attrs } = RecordDoc.fromDoc(opts);

  return yield* attrs.pipe(
    YSchema.find("_tag"),
    Effect.flatMap(Effect.fromOption),
    Effect.flatMap(YSchema.expect("prop")),
  );
});

const initializeRule = Effect.fn("Attrs.initializeRule")(function* (opts: {
  readonly doc: Y.Doc;
  readonly targets: Model.TargetFilter;
}) {
  const { attrs } = RecordDoc.fromDoc({ doc: opts.doc });
  const rule = yield* attrs.pipe(YSchema.set("_tag", "rule"));
  yield* rule.pipe(YSchema.set("rule_storage", Model.RuleStorage.cases.top.make({})));
  yield* rule.pipe(YSchema.set("rule_targets", opts.targets));
  yield* rule.pipe(YSchema.upsertMap("rule_expects"));
  yield* rule.pipe(YSchema.upsertMap("props"));
});

const setRuleStorage = Effect.fn("Attrs.setRuleStorage")(function* (opts: {
  readonly doc: Y.Doc;
  readonly storage: Model.RuleStorage;
}) {
  const rule = yield* editableRuleAttrs({ doc: opts.doc });
  yield* rule.pipe(YSchema.set("rule_storage", opts.storage));
});

const setRuleTargets = Effect.fn("Attrs.setRuleTargets")(function* (opts: {
  readonly doc: Y.Doc;
  readonly targets: Model.TargetFilter;
}) {
  const rule = yield* editableRuleAttrs({ doc: opts.doc });
  yield* rule.pipe(YSchema.set("rule_targets", opts.targets));
});

const setRuleExpectation = Effect.fn("Attrs.setRuleExpectation")(function* (opts: {
  readonly doc: Y.Doc;
  readonly propId: Model.RecordId;
  readonly value: Model.RuleExpectation;
}) {
  const rule = yield* editableRuleAttrs({ doc: opts.doc });
  const expects = yield* rule.pipe(YSchema.upsertMap("rule_expects"));
  yield* expects.pipe(YSchema.set({ propId: opts.propId }, opts.value));
});

const clearRuleExpectation = Effect.fn("Attrs.clearRuleExpectation")(function* (opts: {
  readonly doc: Y.Doc;
  readonly propId: Model.RecordId;
}) {
  const rule = yield* editableRuleAttrs({ doc: opts.doc });
  const expects = yield* rule.pipe(YSchema.findMap("rule_expects"));

  if (Option.isSome(expects)) yield* expects.value.pipe(YSchema.clear({ propId: opts.propId }));
});

const editableRuleAttrs = Effect.fn("Attrs.editableRuleAttrs")(function* (opts: {
  readonly doc: Y.Doc;
}) {
  const { attrs } = RecordDoc.fromDoc(opts);

  return yield* attrs.pipe(
    YSchema.find("_tag"),
    Effect.flatMap(Effect.fromOption),
    Effect.flatMap(YSchema.expect("rule")),
  );
});

const initializePreset = Effect.fn("Attrs.initializePreset")(function* (opts: {
  readonly doc: Y.Doc;
  readonly filter: Model.Filter;
}) {
  const { attrs } = RecordDoc.fromDoc({ doc: opts.doc });
  const preset = yield* attrs.pipe(YSchema.set("_tag", "preset"));
  yield* preset.pipe(YSchema.set("preset_filter", opts.filter));
  yield* preset.pipe(YSchema.upsertMap("props"));
});

const setPresetFilter = Effect.fn("Attrs.setPresetFilter")(function* (opts: {
  readonly doc: Y.Doc;
  readonly filter: Model.Filter;
}) {
  const preset = yield* editablePresetAttrs({ doc: opts.doc });
  yield* preset.pipe(YSchema.set("preset_filter", opts.filter));
});

const setPresetDefault = Effect.fn("Attrs.setPresetDefault")(function* (opts: {
  readonly doc: Y.Doc;
  readonly value: boolean;
}) {
  const preset = yield* editablePresetAttrs({ doc: opts.doc });

  if (!opts.value) return yield* preset.pipe(YSchema.clear("preset_default"));

  yield* preset.pipe(YSchema.set("preset_default", true));
});

const editablePresetAttrs = Effect.fn("Attrs.editablePresetAttrs")(function* (opts: {
  readonly doc: Y.Doc;
}) {
  const { attrs } = RecordDoc.fromDoc(opts);

  return yield* attrs.pipe(
    YSchema.find("_tag"),
    Effect.flatMap(Effect.fromOption),
    Effect.flatMap(YSchema.expect("preset")),
  );
});

const initializeClient = Effect.fn("Attrs.initializeClient")(function* (opts: {
  readonly doc: Y.Doc;
  readonly key: Uint8Array;
}) {
  const { attrs } = RecordDoc.fromDoc({ doc: opts.doc });
  const client = yield* attrs.pipe(YSchema.set("_tag", "client"));
  yield* client.pipe(YSchema.set("client_key", opts.key));
  yield* client.pipe(YSchema.upsertMap("props"));
});

const setClientAccess = Effect.fn("Attrs.setClientAccess")(function* (opts: {
  readonly doc: Y.Doc;
  readonly access: Model.TargetFilter;
}) {
  const { attrs } = RecordDoc.fromDoc(opts);

  const client = yield* attrs.pipe(
    YSchema.find("_tag"),
    Effect.flatMap(Effect.fromOption),
    Effect.flatMap(YSchema.expect("client")),
  );

  yield* client.pipe(YSchema.set("client_access", opts.access));
});

export * as Attrs from "./attrs.service";
