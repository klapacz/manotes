import * as Model from "@manotes/model";
import { Data, Effect, Predicate, Result, Schema, Stream, SubscriptionRef } from "effect";
import { describe, expect, expectTypeOf, it, vi } from "vite-plus/test";
import * as Y from "yjs";
import { AttrsSchema } from "./attrs.schema";
import { Attrs } from "./attrs.service";
import { RecordDoc } from "./record/doc";
import { YSchema } from "./y-schema";
import { BuiltinAttrs } from "./builtin-attrs";

describe("Attrs property editing", () => {
  it("watches local and synced definition defaults and releases its observer", async () => {
    const doc = new Y.Doc();
    const remote = new Y.Doc();
    const map = doc.getMap("attrs");
    const observe = vi.spyOn(map, "observeDeep");
    const unobserve = vi.spyOn(map, "unobserveDeep");

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const attrs = yield* Attrs.Service;
            yield* attrs.initializeProp({
              doc,
              defaultValue: Model.PropValue.cases.bool.make({ val: false }),
            });
            const pull = yield* Stream.toPull(attrs.watch({ doc }));
            const [initial] = yield* pull;
            expect(initial!.attrs).toEqual(
              AttrsSchema.PropAttrs.cases.bool.make({
                prop_type: "bool",
                prop_default: Model.PropValue.cases.bool.make({ val: false }),
              }),
            );

            yield* attrs.setPropDefault({
              doc,
              value: Model.PropValue.cases.bool.make({ val: true }),
            });
            const [local] = yield* pull;
            expect(local!.attrs).toMatchObject({
              prop_default: Model.PropValue.cases.bool.make({ val: true }),
            });

            Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc));
            yield* attrs.setPropDefault({
              doc: remote,
              value: Model.PropValue.cases.bool.make({ val: false }),
            });
            Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
            const [synced] = yield* pull;
            expect(synced!.attrs).toEqual(initial!.attrs);

            const props = doc.getMap("attrs").get("props");
            expect(props).toBeInstanceOf(Y.Map);

            if (!(props instanceof Y.Map)) throw new Error("Missing props map");
            props.set("broken", "not a property value");
            const [invalid] = yield* pull;
            expect(invalid!.attrs).toEqual(initial!.attrs);
            expect(props.get("broken")).toBe("not a property value");

            map.set("prop_default", "broken default");
            const [invalidDefault] = yield* pull;
            expect(invalidDefault!.attrs.prop_type).toBe("bool");
            expect(invalidDefault!.attrs).not.toHaveProperty("prop_default");
            expect(map.get("prop_default")).toBe("broken default");

            yield* attrs.setPropDefault({
              doc,
              value: Model.PropValue.cases.bool.make({ val: false }),
            });
            const [replaced] = yield* pull;
            expect(replaced!.attrs).toEqual(initial!.attrs);

            props.delete("broken");
            const [recovered] = yield* pull;
            expect(recovered!.attrs).toEqual(initial!.attrs);
          }),
        ).pipe(Effect.provide(Attrs.Service.layer)),
      );
      expect(observe).toHaveBeenCalledOnce();
      expect(unobserve).toHaveBeenCalledWith(observe.mock.calls[0]![0]);
    } finally {
      doc.destroy();
      remote.destroy();
    }
  });

  it("rejects wrong default value types and non-properties without changing Yjs", () => {
    const doc = new Y.Doc();

    try {
      Effect.runSync(
        Attrs.Service.use((attrs) => {
          return Effect.gen(function* () {
            const original = Y.encodeStateAsUpdate(doc);
            expect(
              Result.isFailure(
                yield* Effect.result(
                  attrs.setPropDefault({
                    doc,
                    value: Model.PropValue.cases.bool.make({ val: true }),
                  }),
                ),
              ),
            ).toBe(true);
            expect(Y.encodeStateAsUpdate(doc)).toEqual(original);

            yield* attrs.initializeProp({
              doc,
              defaultValue: Model.PropValue.cases.bool.make({ val: false }),
            });
            const before = Y.encodeStateAsUpdate(doc);
            expect(
              Result.isFailure(
                yield* Effect.result(
                  attrs.setPropDefault({
                    doc,
                    value: Model.PropValue.cases.text.make({ val: "wrong" }),
                  }),
                ),
              ),
            ).toBe(true);
            expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
          });
        }).pipe(Effect.provide(Attrs.Service.layer)),
      );
    } finally {
      doc.destroy();
    }
  });

  it("decodes SQL cells and rejects incompatible defaults", () => {
    const row: typeof Model.PropDef.Encoded = {
      id: "archived",
      title: "Archived",
      prop_type: "bool",
      prop_default: Model.PropValue.cases.bool.make({ val: false }),
    };

    const def = Schema.decodeUnknownSync(Model.PropDef)(row);
    expect(def).toEqual({
      ...row,
      prop_default: Model.PropValue.cases.bool.make({ val: false }),
    });
    expect(Schema.encodeSync(Model.PropDef)(def)).toEqual(row);

    const decode = Schema.decodeUnknownResult(Model.PropDef);
    expect(Result.isFailure(decode({ ...row, prop_type: null }))).toBe(true);

    const incompatible = {
      ...row,
      prop_default: Model.PropValue.cases.number.make({ val: 1 }),
    };

    expect(Result.isFailure(decode(incompatible))).toBe(true);
    expect(incompatible.prop_default).toEqual(Model.PropValue.cases.number.make({ val: 1 }));
  });

  it("preserves defaults and assignments when changing kind, and allows explicit replacement", () => {
    const doc = new Y.Doc();
    const propId = Model.RecordId.make("hours");
    const original = Model.PropValue.cases.bool.make({ val: false });

    try {
      Effect.runSync(
        Attrs.Service.use((attrs) => {
          return Effect.gen(function* () {
            yield* attrs.initializeProp({ doc, defaultValue: original });
            yield* attrs.setProp({
              doc,
              recordId: Model.RecordId.make("record"),
              propId,
              value: original,
            });
            yield* attrs.setPropType({ doc, type: "number" });
            const map = doc.getMap("attrs");
            expect(map.get("prop_type")).toBe("number");
            expect(map.get("prop_default")).toEqual(original);
            expect(map.toJSON().props[propId]).toEqual(original);

            const before = Y.encodeStateAsUpdate(doc);
            expect(
              Result.isFailure(
                yield* Effect.result(
                  attrs.setPropDefault({
                    doc,
                    // oxlint-disable-next-line anti-slop-effect/no-manual-tagged-construction
                    value: { _tag: "number", val: Infinity },
                  }),
                ),
              ),
            ).toBe(true);
            expect(Y.encodeStateAsUpdate(doc)).toEqual(before);

            const value = Model.PropValue.cases.number.make({ val: 7.5 });
            yield* attrs.setPropDefault({ doc, value });
            expect(map.get("prop_default")).toEqual(value);
            yield* attrs.clearPropDefault({ doc });
            expect(map.has("prop_default")).toBe(false);
            expect(map.toJSON().props[propId]).toEqual(original);
          });
        }).pipe(Effect.provide(Attrs.Service.layer)),
      );
    } finally {
      doc.destroy();
    }
  });

  it("ties each entry's value type to its definition", () => {
    expectTypeOf<Attrs.Entry<"bool">["value"]>()
      .extract<{ readonly _tag: "Valid" }>()
      .toEqualTypeOf<{
        readonly _tag: "Valid";
        readonly value: typeof Model.PropValue.cases.bool.Type;
      }>();
    expectTypeOf<Attrs.Entry<"number">["value"]>()
      .extract<{ readonly _tag: "Valid" }>()
      .toEqualTypeOf<{
        readonly _tag: "Valid";
        readonly value: typeof Model.PropValue.cases.number.Type;
      }>();
    expectTypeOf<{
      readonly def: Model.PropDef<"bool">;
      readonly value: {
        readonly _tag: "Valid";
        readonly value: typeof Model.PropValue.cases.number.Type;
      };
    }>().not.toExtend<Attrs.Entry>();
  });

  it("observes initial, local and synced assignments, malformed values and map replacement", async () => {
    const doc = new Y.Doc();
    const remote = new Y.Doc();
    const root = doc.getMap("attrs");
    const props = new Y.Map();
    const propId = Model.RecordId.make("archived");
    const recordId = Model.RecordId.make("note");
    const initial = Model.PropValue.cases.bool.make({ val: false });

    const def: typeof Model.PropDefs.bool.Type = {
      id: propId,
      title: "Archived",
      prop_type: "bool",
      prop_default: initial,
    };

    root.set("props", props);
    props.set(propId, initial);
    props.set("unknown-property", "untouched");
    const observe = vi.spyOn(root, "observeDeep");
    const unobserve = vi.spyOn(root, "unobserveDeep");

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const attrs = yield* Attrs.Service;

            const pull = yield* Stream.toPull(
              attrs.watchProps({ doc, defs: Stream.succeed([def]) }),
            );

            const [first] = yield* pull;
            expect(first).toEqual([{ def, value: Attrs.ValueState.Valid({ value: initial }) }]);
            const entry = first[0]!;

            if (Predicate.isTagged(entry.value, "Valid")) {
              expectTypeOf(entry.value.value).toEqualTypeOf<Model.PropValue>();
            }

            yield* attrs.setProp({
              doc,
              recordId,
              propId,
              value: Model.PropValue.cases.bool.make({ val: true }),
            });
            const [local] = yield* pull;
            expect(local[0]!.value).toEqual(
              Attrs.ValueState.Valid({
                value: Model.PropValue.cases.bool.make({ val: true }),
              }),
            );
            expect(first[0]!.value).toEqual(Attrs.ValueState.Valid({ value: initial }));

            Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc));
            remote.getMap<Y.Map<unknown>>("attrs").get("props")!.set(propId, initial);
            Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
            const [synced] = yield* pull;
            expect(synced[0]!.value).toEqual(Attrs.ValueState.Valid({ value: initial }));

            props.set(propId, "broken");
            const [malformed] = yield* pull;
            expect(malformed[0]!.value).toEqual(Attrs.ValueState.Invalid({}));
            expect(props.get(propId)).toBe("broken");

            yield* attrs.clearProp({ doc, propId });
            const [cleared] = yield* pull;
            expect(cleared).toEqual([{ def, value: Attrs.ValueState.Unset() }]);
            expect(props.get("unknown-property")).toBe("untouched");

            const replacement = new Y.Map();
            replacement.set(propId, initial);
            root.set("props", replacement);
            const [replaced] = yield* pull;
            expect(replaced[0]!.value).toEqual(Attrs.ValueState.Valid({ value: initial }));

            replacement.set(propId, null);
            const [invalid] = yield* pull;
            expect(invalid[0]!.value).toEqual(Attrs.ValueState.Invalid({}));
          }),
        ).pipe(Effect.provide(Attrs.Service.layer)),
      );

      expect(observe).toHaveBeenCalledOnce();
      expect(unobserve).toHaveBeenCalledOnce();
      expect(unobserve).toHaveBeenCalledWith(observe.mock.calls[0]![0]);
    } finally {
      doc.destroy();
      remote.destroy();
    }
  });

  it("reacts to def changes and keeps wrong-kind assignments invalid", async () => {
    const doc = new Y.Doc();
    const propId = Model.RecordId.make("archived");
    const initial = Model.PropValue.cases.bool.make({ val: false });

    const def: typeof Model.PropDefs.bool.Type = {
      id: propId,
      title: "Archived",
      prop_type: "bool",
      prop_default: initial,
    };

    const props = new Y.Map();
    doc.getMap("attrs").set("props", props);
    props.set(propId, initial);

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const attrs = yield* Attrs.Service;

            const defs = yield* SubscriptionRef.make<readonly Model.PropDef[]>([]);

            const pull = yield* Stream.toPull(
              attrs.watchProps({ doc, defs: SubscriptionRef.changes(defs) }),
            );

            expect(yield* pull).toEqual([[]]);

            yield* SubscriptionRef.set(defs, [def]);
            const [added] = yield* pull;
            expect(added).toEqual([{ def, value: Attrs.ValueState.Valid({ value: initial }) }]);

            const updated = {
              ...def,
              title: "Hidden",
              prop_default: Model.PropValue.cases.bool.make({ val: true }),
            };

            yield* SubscriptionRef.set(defs, [updated]);
            const [changed] = yield* pull;
            expect(changed).toEqual([
              { def: updated, value: Attrs.ValueState.Valid({ value: initial }) },
            ]);

            const text = Model.PropValue.cases.text.make({ val: "false" });
            props.set(propId, text);
            const [invalid] = yield* pull;
            expect(invalid[0]!.value).toEqual(Attrs.ValueState.Invalid({ value: text }));

            const textDef = Model.PropDefs.text.make({
              id: propId,
              title: "Description",

              prop_type: "text",
              prop_default: null,
            });

            yield* SubscriptionRef.set(defs, [textDef]);
            const [retyped] = yield* pull;
            expect(retyped).toEqual([
              {
                def: textDef,
                value: Attrs.ValueState.Valid({
                  value: text,
                }),
              },
            ]);

            yield* SubscriptionRef.set(defs, []);
            expect(yield* pull).toEqual([[]]);
            expect(props.get(propId)).toEqual(text);
          }),
        ).pipe(Effect.provide(Attrs.Service.layer)),
      );
    } finally {
      doc.destroy();
    }
  });

  it("reads and writes every property kind, leaving defaults unset and malformed numbers invalid", async () => {
    const doc = new Y.Doc();
    const recordId = Model.RecordId.make("note");

    const values = [
      Model.PropValue.cases.text.make({ val: "hello" }),
      Model.PropValue.cases.number.make({ val: 7 }),
      Model.PropValue.cases.bool.make({ val: false }),
      Model.PropValue.cases.enum.make({ val: Model.RecordId.make("choice") }),
      Model.PropValue.cases.link.make({ val: Model.RecordId.make("linked-record") }),
    ];

    const defs = values.map((value) => {
      return Schema.decodeUnknownSync(Model.PropDef)({
        id: value._tag,
        title: value._tag,

        prop_type: value._tag,
        prop_default: value,
        prop_targets: null,
      });
    });

    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const attrs = yield* Attrs.Service;

            const pull = yield* Stream.toPull(
              attrs.watchProps({ doc, defs: Stream.succeed(defs) }),
            );

            const [initial] = yield* pull;
            expect(initial).toEqual(
              defs.map((def) => ({
                def,
                value: Attrs.ValueState.Unset(),
              })),
            );

            for (const value of values) {
              const propId = Model.RecordId.make(value._tag);
              yield* attrs.setProp({ doc, recordId, propId, value });
              const [updated] = yield* pull;
              expect(updated.find((entry) => entry.def.id === propId)?.value).toEqual(
                Attrs.ValueState.Valid({ value }),
              );
            }

            const props = doc.getMap<Y.Map<unknown>>("attrs").get("props")!;
            const malformed = { ...values[1], val: Infinity };
            props.set("number", malformed);
            const [invalid] = yield* pull;
            expect(invalid.find((entry) => entry.def.id === "number")?.value).toEqual(
              Attrs.ValueState.Invalid({}),
            );
            expect(props.get("number")).toEqual(malformed);
          }),
        ).pipe(Effect.provide(Attrs.Service.layer)),
      );
    } finally {
      doc.destroy();
    }
  });

  it("rejects assigning a property to its own def before changing the document", () => {
    const doc = new Y.Doc();
    const propId = BuiltinAttrs.archivedId;

    try {
      const result = Effect.runSync(
        Attrs.Service.use((attrs) => {
          return attrs.setProp({
            doc,
            recordId: propId,
            propId,
            value: Model.PropValue.cases.bool.make({ val: true }),
          });
        }).pipe(Effect.provide(Attrs.Service.layer), Effect.result),
      );

      expect(Result.isFailure(result)).toBe(true);
      expect(doc.getMap("attrs").toJSON()).toEqual({});
    } finally {
      doc.destroy();
    }
  });

  it("clears malformed assignments without decoding them or creating missing maps", () => {
    const doc = new Y.Doc();
    const propId = Model.RecordId.make("archived");

    try {
      Effect.runSync(
        Attrs.Service.use((attrs) => {
          return Effect.gen(function* () {
            yield* attrs.clearProp({ doc, propId });
            expect(doc.getMap("attrs").toJSON()).toEqual({});

            const props = new Y.Map();
            doc.getMap("attrs").set("props", props);
            props.set(propId, "broken");
            yield* attrs.clearProp({ doc, propId });
            expect(props.has(propId)).toBe(false);
          });
        }).pipe(Effect.provide(Attrs.Service.layer)),
      );
    } finally {
      doc.destroy();
    }
  });
});

describe("Attrs grouped property editing", () => {
  it("keeps top and rule-group values independent, preserves siblings, and syncs edits", () => {
    const { doc, attrs: cursor } = RecordDoc.make();
    const remote = RecordDoc.make();
    const recordId = Model.RecordId.make("record_id:issue");
    const task = Model.RecordId.make("rule_id:task");
    const other = Model.RecordId.make("rule_id:other");
    const priority = Model.RecordId.make("prop_id:priority");
    const cycle = Model.RecordId.make("prop_id:cycle");
    const one = Model.PropValue.cases.number.make({ val: 1 });
    const two = Model.PropValue.cases.number.make({ val: 2 });

    try {
      Effect.runSync(
        Effect.gen(function* () {
          const attrs = yield* Attrs.Service;
          yield* attrs.setProp({ doc, recordId, propId: priority, value: one });
          yield* attrs.setGroupProp({ doc, recordId, ruleId: task, propId: priority, value: two });
          yield* attrs.setGroupProp({ doc, recordId, ruleId: task, propId: cycle, value: one });
          yield* attrs.setGroupProp({ doc, recordId, ruleId: other, propId: priority, value: one });
          yield* attrs.setGroupProp({ doc, recordId, ruleId: task, propId: priority, value: one });
          yield* attrs.clearGroupProp({ doc, ruleId: task, propId: priority });

          const expected = {
            priority: one,
            task: AttrsSchema.PropGroup.make({ props: { [cycle]: one } }),
            other: AttrsSchema.PropGroup.make({ props: { [priority]: one } }),
          };

          expect(yield* YSchema.exportStrict(cursor)).toMatchObject({
            props: {
              [priority]: expected.priority,
              [task]: expected.task,
              [other]: expected.other,
            },
          });
          Y.applyUpdate(remote.doc, Y.encodeStateAsUpdate(doc));
          yield* attrs.setGroupProp({
            doc: remote.doc,
            recordId,
            ruleId: task,
            propId: priority,
            value: two,
          });
          Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote.doc));
          expect(yield* YSchema.exportStrict(cursor)).toEqual(
            yield* YSchema.exportStrict(remote.attrs),
          );
          expect(doc.getMap("attrs").toJSON().props[task].props[priority]).toEqual(two);
        }).pipe(Effect.provide(Attrs.Service.layer)),
      );
    } finally {
      doc.destroy();
      remote.doc.destroy();
    }
  });

  it("clears without creating maps and retains empty groups", () => {
    const { doc, attrs: cursor } = RecordDoc.make();
    const ruleId = Model.RecordId.make("rule_id:task");
    const propId = Model.RecordId.make("prop_id:priority");

    try {
      Effect.runSync(
        Effect.gen(function* () {
          const attrs = yield* Attrs.Service;
          yield* attrs.clearGroupProp({ doc, ruleId, propId });
          expect(doc.getMap("attrs").toJSON()).toEqual({});
          yield* attrs.setGroupProp({
            doc,
            ruleId,
            propId,
            recordId: Model.RecordId.make("record_id:issue"),
            value: Model.PropValue.cases.number.make({ val: 1 }),
          });
          yield* attrs.clearGroupProp({ doc, ruleId, propId });
          expect(yield* YSchema.exportStrict(cursor)).toMatchObject({
            props: { [ruleId]: AttrsSchema.PropGroup.make({ props: {} }) },
          });
        }).pipe(Effect.provide(Attrs.Service.layer)),
      );
    } finally {
      doc.destroy();
    }
  });

  it("rejects scalar collisions and self-assignment without changing saved data", () => {
    const { doc } = RecordDoc.make();
    const recordId = Model.RecordId.make("record_id:issue");
    const ruleId = Model.RecordId.make("rule_id:task");
    const propId = Model.RecordId.make("prop_id:priority");
    const value = Model.PropValue.cases.bool.make({ val: true });

    try {
      Effect.runSync(
        Effect.gen(function* () {
          const attrs = yield* Attrs.Service;
          yield* attrs.setProp({ doc, recordId, propId: ruleId, value });
          const before = Y.encodeStateAsUpdate(doc);

          for (const operation of [
            attrs.setGroupProp({ doc, recordId, ruleId, propId, value }),
            attrs.clearGroupProp({ doc, ruleId, propId }),
            attrs.setGroupProp({ doc, recordId: propId, ruleId, propId, value }),
          ]) {
            expect(Result.isFailure(yield* Effect.result(operation))).toBe(true);
            expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
          }
        }).pipe(Effect.provide(Attrs.Service.layer)),
      );
    } finally {
      doc.destroy();
    }
  });
});

describe("Attrs rule editing", () => {
  it("edits expectations independently and preserves them when targets change", () => {
    const { doc, attrs: cursor } = RecordDoc.make();
    const priority = Model.RecordId.make("priority");
    const assignee = Model.RecordId.make("assignee");
    const required = Model.RuleExpectation.cases.required.make({});
    const optional = Model.RuleExpectation.cases.optional.make({});
    const initial = Model.TargetFilter.make([]);

    const targets = Model.TargetFilter.make([
      Data.taggedEnum<Model.TargetFilterExpr>().cmp({ val: ["title", "exists", true] }),
    ]);

    try {
      Effect.runSync(
        Effect.gen(function* () {
          const attrs = yield* Attrs.Service;
          yield* attrs.initializeRule({ doc, targets: initial });
          yield* attrs.setRuleExpectation({ doc, propId: priority, value: required });
          yield* attrs.setRuleExpectation({ doc, propId: assignee, value: optional });
          yield* attrs.setRuleTargets({ doc, targets });
          expect(yield* YSchema.exportStrict(cursor)).toEqual(
            Data.taggedEnum<AttrsSchema.Attrs>().rule({
              props: {},
              rule_storage: Model.RuleStorage.cases.top.make({}),
              rule_targets: targets,
              rule_expects: { [priority]: required, [assignee]: optional },
            }),
          );

          yield* attrs.setRuleExpectation({ doc, propId: priority, value: optional });
          yield* attrs.clearRuleExpectation({ doc, propId: assignee });
          expect(yield* YSchema.exportStrict(cursor)).toMatchObject({
            rule_targets: targets,
            rule_expects: { priority: optional },
          });
        }).pipe(Effect.provide(Attrs.Service.layer)),
      );
    } finally {
      doc.destroy();
    }
  });

  it("watches storage edits and synced replacements without changing targets or expectations", async () => {
    const { doc, attrs: cursor } = RecordDoc.make();
    const remote = new Y.Doc();
    const top = Model.RuleStorage.cases.top.make({});
    const group = Model.RuleStorage.cases.group.make({});
    const priority = Model.RecordId.make("priority");
    const required = Model.RuleExpectation.cases.required.make({});
    const targets = Model.TargetFilter.make([]);

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const attrs = yield* Attrs.Service;
          yield* attrs.initializeRule({ doc, targets });
          yield* attrs.setRuleExpectation({ doc, propId: priority, value: required });
          const pull = yield* Stream.toPull(attrs.watch({ doc }));
          const [initial] = yield* pull;
          expect(initial!.attrs.rule_storage).toEqual(top);

          yield* attrs.setRuleStorage({ doc, storage: group });
          const [local] = yield* pull;
          expect(local!.attrs.rule_storage).toEqual(group);
          expect(doc.getMap("attrs").get("rule_storage")).not.toBeInstanceOf(Y.Map);

          Y.applyUpdate(remote, Y.encodeStateAsUpdate(doc));
          yield* attrs.setRuleStorage({ doc: remote, storage: top });
          Y.applyUpdate(doc, Y.encodeStateAsUpdate(remote));
          const [synced] = yield* pull;
          expect(synced!.attrs).toEqual(initial!.attrs);

          doc.getMap("attrs").set("rule_storage", "broken");
          const [invalid] = yield* pull;
          expect(invalid!.attrs.rule_storage).toBeUndefined();
          expect(doc.getMap("attrs").get("rule_storage")).toBe("broken");
          expect(Result.isFailure(yield* YSchema.exportStrict(cursor).pipe(Effect.result))).toBe(
            true,
          );

          yield* attrs.setRuleStorage({ doc, storage: group });
          const [replaced] = yield* pull;
          expect(replaced!.attrs).toEqual({ ...initial!.attrs, rule_storage: group });
          expect(yield* YSchema.exportStrict(cursor)).toEqual(replaced!.attrs);
        }).pipe(Effect.provide(Attrs.Service.layer), Effect.scoped),
      );
    } finally {
      doc.destroy();
      remote.destroy();
    }
  });
});

describe("Attrs preset editing", () => {
  it("sets and clears preset_default while keeping preset docs strictly valid", () => {
    const { doc, attrs: cursor } = RecordDoc.make();

    const filter = Model.Filter.make([Model.makeFilterExpr.cmp({ val: ["_tag", "=", "note"] })]);

    try {
      Effect.runSync(
        Effect.gen(function* () {
          const makeAttrs = Data.taggedEnum<AttrsSchema.Attrs>();
          const attrs = yield* Attrs.Service;
          yield* attrs.initializePreset({ doc, filter });
          expect(yield* YSchema.exportStrict(cursor)).toEqual(
            makeAttrs.preset({
              props: {},
              preset_filter: filter,
            }),
          );

          yield* attrs.setPresetDefault({ doc, value: true });
          expect(yield* YSchema.exportStrict(cursor)).toEqual(
            makeAttrs.preset({
              props: {},
              preset_filter: filter,
              preset_default: true,
            }),
          );

          yield* attrs.setPresetDefault({ doc, value: false });
          expect(doc.getMap("attrs").has("preset_default")).toBe(false);
          expect(yield* YSchema.exportStrict(cursor)).toEqual(
            makeAttrs.preset({
              props: {},
              preset_filter: filter,
            }),
          );
        }).pipe(Effect.provide(Attrs.Service.layer)),
      );
    } finally {
      doc.destroy();
    }
  });

  it("rejects setPresetDefault on non-preset docs without mutating Yjs", () => {
    const doc = new Y.Doc();

    try {
      Effect.runSync(
        Attrs.Service.use((attrs) => {
          return Effect.gen(function* () {
            const before = Y.encodeStateAsUpdate(doc);
            expect(
              Result.isFailure(yield* Effect.result(attrs.setPresetDefault({ doc, value: true }))),
            ).toBe(true);
            expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
          });
        }).pipe(Effect.provide(Attrs.Service.layer)),
      );
    } finally {
      doc.destroy();
    }
  });
});
