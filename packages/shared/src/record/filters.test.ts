import * as Model from "@manotes/model";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { identity, Match, Option, Predicate, Schema } from "effect";
import { BuiltinAttrs } from "../builtin-attrs";
import { PaneSchema } from "./pane.schema";
import { RecordSearch } from "./search";
import { Filters } from "./filters";

const expr = Model.makeFilterExpr;

const registry = Filters.builtin;

const id = Model.RecordId.make("priority");

const other = Model.RecordId.make("other");

describe("Filters definitions and Outline operations", () => {
  it("restores the original stream after negating the root twice", () => {
    const filter = [Filters.aliases.unarchived.make(), Filters.body.make("work")];
    const either = [expr.or({ val: filter })];
    expect(Filters.negateRoot(filter)).toEqual([expr.not({ val: expr.and({ val: filter }) })]);
    expect(Filters.negateRoot(Filters.negateRoot(filter))).toEqual(filter);
    expect(Filters.negateRoot(Filters.negateRoot(either))).toEqual(either);
  });

  it("keeps negation on the edited group and collapses it with the last operand", () => {
    const first = Filters.body.make("first");
    const second = Filters.body.make("second");
    const group = expr.or({ val: [first, Filters.negate(second)] });
    const excluded = Filters.negate(group);
    const filter = [excluded];
    const next = Filters.body.make("third");

    expect(Filters.negate(excluded)).toEqual(group);
    expect(Filters.updateGroup(filter, [0], (siblings) => [...siblings, next])).toEqual([
      expr.not({ val: expr.or({ val: [first, Filters.negate(second), next] }) }),
    ]);
    expect(Filters.removeExpression(filter, [0, 0])).toEqual([second]);
    expect(Filters.removeExpression(filter, [0, 1])).toEqual([Filters.negate(first)]);
    expect(Filters.removeExpression(filter, [0])).toEqual([]);
  });

  it("keeps exclusions when adding another comparison on the same field", () => {
    const exclude = Filters.negate(Filters.body.make("draft"));
    const include = Filters.body.make("project");
    expect(registry.setExpression([exclude], include, "and")).toEqual([exclude, include]);
  });

  it("offers valid and invalid choices only in stream registries, including nested filters", () => {
    const streams = Filters.forStreams(registry);

    for (const violation of [true, false]) {
      const expression = expr.cmp({
        val: [["prop", BuiltinAttrs.archivedId], "violation", violation],
      });

      expect(registry.findGroup(expression)).toEqual(Option.none());
      const group = Option.getOrThrow(streams.findGroup(expression));
      expect(group.entries).toHaveLength(3);
      expect(Option.isSome(streams.getLabel(expression))).toBe(true);
      const nested = [expr.or({ val: [expr.and({ val: [expression] })] })];
      expect(Schema.decodeUnknownOption(Model.TargetFilter)(nested)).toEqual(Option.none());
    }
  });

  it("keeps property violations in each property's group and labels built-in and custom properties", () => {
    const definitions = Filters.fromDefinitions([
      ...BuiltinAttrs.defs,
      { id, title: "Priority", prop_type: "number", prop_default: null },
    ]);

    const streams = Filters.forStreams(definitions);

    expect(
      streams.groups.some((group) => Filters.renderLabel(group.label) === "Property violations"),
    ).toBe(false);

    for (const propId of [id, BuiltinAttrs.archivedId]) {
      const expression = expr.cmp({ val: [["prop", propId], "violation", true] });
      const group = Option.getOrThrow(streams.findGroup(expression));
      expect(group.propertyId).toBe(propId);
      expect(definitions.findGroup(expression)).toEqual(Option.none());
      const label = Option.getOrThrow(streams.getLabel(expression));
      const rendered = Filters.renderLabel(label, () => "Priority");

      if (propId === BuiltinAttrs.archivedId) {
        expect(rendered).toBe('Property "Archived" violations');
      } else expect(rendered).toBe('Property "Priority" violations');
    }

    expect(Filters.ruleViolation.picker.label).toBe("Rule violations");
  });

  it("uses distinct family tokens even when their labels match", () => {
    expect(Filters.family("recordType")).not.toBe(Filters.family("recordType"));
    expectTypeOf<string>().not.toMatchTypeOf<NonNullable<Filters.Named["family"]>>();
  });

  it("labels aliases but finds their original property group without duplicating Archived", () => {
    const unarchived = Filters.aliases.unarchived.make();
    expect(Filters.renderLabel(Option.getOrThrow(registry.getLabel(unarchived)))).toBe(
      "Unarchived",
    );
    const group = Option.getOrThrow(registry.findGroup(unarchived));
    expect(Filters.renderLabel(group.label)).toBe("Archived");
    expect(group.entries).toHaveLength(2);
    expect(
      registry.groups.filter((candidate) => Filters.renderLabel(candidate.label) === "Archived"),
    ).toHaveLength(1);

    const unmatched = Filters.named({
      expression: Model.makeTargetFilterExpr.or({ val: [] }),
      getLabel: () => Filters.Label.Literal({ val: "Custom" }),
    });

    const custom = Filters.create({ groups: [], aliases: [unmatched] });
    expect(custom.findGroup(unmatched.make())).toEqual(Option.none());
  });

  it("replaces matching direct siblings once, keeps other operators and descendants", () => {
    const first = Filters.body.make("first");
    const next = Filters.body.make("next");
    const archived = Filters.aliases.unarchived.make();
    const nested = expr.or({ val: [first] });
    const exists = expr.cmp({ val: [["prop", BuiltinAttrs.archivedId], "exists", true] });
    expect(
      registry.setExpression(
        [first, archived, Filters.body.make("duplicate"), nested, exists],
        next,
        "and",
      ),
    ).toEqual([next, archived, nested, exists]);
    expect(registry.setExpression([archived, exists], archived, "and")).toEqual([archived, exists]);
    expect(
      Filters.updateGroup([nested], [0], (siblings) => {
        return registry.setExpression(siblings, next, "or");
      }),
    ).toEqual([expr.or({ val: [first, next] })]);
  });

  it("replaces recognized family and comparison choices in AND and appends alternatives in OR", () => {
    const enumChoices = [Filters.enumOptions.make(id), Filters.enumOptions.make(other)];

    const kindChoices = Model.RecordTag.literals.map((tag) => {
      return expr.cmp({ val: ["_tag", "=", tag] });
    });

    const archived = Filters.aliases.unarchived.make();

    for (const choices of [enumChoices, kindChoices]) {
      for (const previous of choices) {
        for (const next of choices) {
          expect(registry.setExpression([previous, archived], next, "and")).toEqual([
            next,
            archived,
          ]);
          expect(registry.setExpression([previous, archived], next, "or")).toEqual([
            previous,
            archived,
            next,
          ]);
        }
      }
    }

    expect(registry.setExpression(enumChoices, Filters.enumOptions.make(other), "and")).toEqual([
      Filters.enumOptions.make(other),
    ]);
  });

  it("appends comparison alternatives in OR and preserves custom groups in AND", () => {
    const first = Filters.body.make("first");
    const next = Filters.body.make("next");
    expect(registry.setExpression([first], next, "or")).toEqual([first, next]);

    const custom = expr.and({ val: [expr.cmp({ val: ["_tag", "=", "note"] }), first] });
    const options = Filters.enumOptions.make(id);
    expect(registry.setExpression([custom], options, "and")).toEqual([custom, options]);
    expect(registry.setExpression([custom], options, "or")).toEqual([custom, options]);
  });

  it("exposes Record kind without a Type group while still recognizing hidden aliases", () => {
    expect(registry.groups.some((group) => Filters.renderLabel(group.label) === "Type")).toBe(
      false,
    );
    expect(registry.findGroup(Filters.enumOptions.make(id))).toEqual(Option.none());
    expect(
      Filters.renderLabel(
        Option.getOrThrow(registry.getLabel(Filters.enumOptions.make(id))),
        () => "Priority",
      ),
    ).toBe("Enum options · Priority");
    const raw = expr.cmp({ val: ["_tag", "=", "owned"] });
    expect(Filters.renderLabel(Option.getOrThrow(registry.findGroup(raw)).label)).toBe(
      "Record kind",
    );
  });

  it("uses picker choice labels for comparisons by default", () => {
    const expressions = [
      ...Model.RecordTag.literals.map((tag) => expr.cmp({ val: ["_tag", "=", tag] })),
      expr.cmp({ val: ["owned_type", "=", "enum_option"] }),
    ];

    for (const expression of expressions) {
      const entry = registry.cmp.find((entry) => Option.isSome(entry.selection(expression)))!;
      const picker = entry.picker;

      if (!picker || !Predicate.isTagged(picker, "Choices")) {
        throw new Error("Expected a choice picker");
      }

      const raw = Option.getOrThrow(entry.selection(expression));

      const choice = picker.groups
        .flatMap((group) => group.choices)
        .find((item) => item.value === raw)!;

      const label = Option.getOrThrow(picker.getLabel(raw));
      expect(Filters.renderLabel(label)).toBe(choice.label);
      expect(entry.getLabel(expression)).toEqual(Option.some(label));
      expect(registry.getLabel(expression)).toEqual(Option.some(label));
      expect(entry.select(raw)).toEqual(Option.some(expression));
    }
  });

  it("unmaps choice values for default labels and rejects unrecognized expressions", () => {
    const entry = Filters.comparison({
      when: [["prop", id], "=", Schema.is(Model.PropValue.cases.bool)],
      make: (value: Model.PropValue) => [["prop", id], "=", value] as const,
      picker: Filters.Picker.Choices({
        label: "Status",
        groups: [{ label: "Values", choices: [{ label: "Off", value: false }] }],
        map: (val: boolean) => Model.PropValue.cases.bool.make({ val }),
        unmap: (value) => {
          return Option.map(
            Schema.decodeUnknownOption(Model.PropValue.cases.bool)(value),
            (value) => value.val,
          );
        },
      }),
    });

    const value = Model.PropValue.cases.bool.make({ val: false });
    const expression = entry.make(value);
    expect(entry.getLabel(expression)).toEqual(Option.some(Filters.Label.Literal({ val: "Off" })));
    expect(entry.selection(expression)).toEqual(Option.some(false));
    expect(entry.select(false)).toEqual(Option.some(expression));

    for (const unknown of [
      entry.make(Model.PropValue.cases.bool.make({ val: true })),
      expr.cmp({ val: [["prop", id], "=", Model.PropValue.cases.text.make({ val: "false" })] }),
      expr.cmp({ val: [["prop", other], "=", value] }),
      expr.cmp({ val: [["prop", id], "exists", false] }),
      expr.and({ val: [expression] }),
    ]) {
      expect(entry.getLabel(unknown)).toEqual(Option.none());
      expect(entry.selection(unknown)).toEqual(Option.none());
    }
  });

  it("keeps explicit contextual labels and alias precedence over choice labels", () => {
    const expression = Filters.aliases.unarchived.make();
    const entry = Filters.property(BuiltinAttrs.archived).entries[0]!;
    expect(Filters.renderLabel(Option.getOrThrow(entry.getLabel(expression)))).toBe(
      "Archived is False",
    );
    expect(Filters.renderLabel(Option.getOrThrow(registry.getLabel(expression)))).toBe(
      "Unarchived",
    );
  });

  it("keeps set and unset as presence comparisons for every property kind and Title", () => {
    const definitions = [
      BuiltinAttrs.archived,
      { id, title: "Text", prop_type: "text" as const, prop_default: null },
      { id, title: "Number", prop_type: "number" as const, prop_default: null },
      { id, title: "Date", prop_type: "date" as const, prop_default: null },
      { id, title: "Link", prop_type: "link" as const, prop_default: null, prop_targets: [] },
      { id, title: "Enum", prop_type: "enum" as const, prop_default: null },
    ];

    for (const definition of definitions) {
      const entry = Filters.property(definition).entries[1]!;

      for (const value of [true, false]) {
        const expression = expr.cmp({ val: [["prop", definition.id], "exists", value] });
        expect(entry.select(value)).toEqual(Option.some(expression));
        expect(entry.selection(expression)).toEqual(Option.some(value));
        expect(
          Filters.renderLabel(Option.getOrThrow(entry.getLabel(expression)), () => "Field"),
        ).toBe(
          `${definition.id === BuiltinAttrs.archivedId ? "Archived" : "Field"} is ${value ? "set" : "unset"}`,
        );
      }
    }

    for (const value of [true, false]) {
      const expression = expr.cmp({ val: ["title", "exists", value] });
      expect(Filters.renderLabel(Option.getOrThrow(registry.getLabel(expression)))).toBe(
        `Title is ${value ? "set" : "unset"}`,
      );
    }
  });

  it("round-trips title text with distinct labels for each operator", () => {
    for (const [operator, label] of [
      ["=", "Title is"],
      ["contains", "Title contains"],
    ] as const) {
      const expression = expr.cmp({ val: ["title", operator, "Kind"] });
      const group = Option.getOrThrow(registry.findGroup(expression));
      expect(Filters.renderLabel(group.label)).toBe(label);
      expect(group.entries[0]!.select("Kind")).toEqual(Option.some(expression));
      expect(Filters.renderLabel(Option.getOrThrow(registry.getLabel(expression)))).toBe(
        `${label} “Kind”`,
      );
    }
  });

  it("removes only the selected expression, drops empty groups and unwraps single children", () => {
    const notes = expr.cmp({ val: ["_tag", "=", "note"] });
    const archived = Filters.aliases.unarchived.make();
    expect(Filters.removeExpression([notes, archived], [0])).toEqual([archived]);
    expect(
      Filters.removeExpression(
        [expr.or({ val: [notes, expr.and({ val: [archived] })] })],
        [0, 1, 0],
      ),
    ).toEqual([notes]);
  });

  it("keeps fixed and parameterized named builders distinct with the same definition kind", () => {
    expectTypeOf(Filters.aliases.unarchived.make).parameters.toEqualTypeOf<[]>();
    expectTypeOf(Filters.enumOptions.make).parameters.toEqualTypeOf<[Model.RecordId]>();
    expect(Filters.aliases.unarchived._tag).toBe(Filters.enumOptions._tag);
    expect(Filters.aliases.unarchived.selection(Filters.aliases.unarchived.make())).toEqual(
      Option.some(undefined),
    );
    expect(Filters.enumOptions.selection(Filters.enumOptions.make(id))).toEqual(Option.some(id));
    expect(
      Filters.renderLabel(
        Option.getOrThrow(Filters.enumOptions.getLabel(Filters.enumOptions.make(id))),
        () => "Priority",
      ),
    ).toBe("Enum options · Priority");
  });

  it("maps values into canonical comparisons and restores picker selections", () => {
    const bool = Filters.property(BuiltinAttrs.archived).entries[0]!;
    const selection = bool.select(false);
    expect(selection).toEqual(Option.some(Filters.aliases.unarchived.make()));
    expect(Option.flatMap(selection, bool.selection)).toEqual(Option.some(false));

    const enumGroup = Filters.property({
      id,
      title: "Priority",
      prop_type: "enum",
      prop_default: null,
    });

    const entry = enumGroup.entries[0]!;
    const value = entry.select(other);
    expect(Option.flatMap(value, entry.selection)).toEqual(Option.some(other));
    expect(entry.picker).toMatchObject({ filter: [Filters.enumOptions.make(id)] });
    expect(Filters.enumOptions.selection(Filters.enumOptions.make(id))).toEqual(Option.some(id));

    const changed = Filters.fromDefinitions([
      { id, title: "Priority", prop_type: "number", prop_default: null },
    ]);

    expect(Option.flatMap(value, changed.findGroup)).toEqual(Option.none());

    const unknown = expr.cmp({
      val: [["prop", id], "=", Model.PropValue.cases.text.make({ val: "retain" })],
    });

    expect(Filters.updateGroup([unknown], [], identity)).toEqual([unknown]);
  });

  it("checks explicit mappings and restores all property picker values", () => {
    const text = Filters.Picker.Text({
      label: "Text",
      map: identity,
      unmap: Schema.decodeUnknownOption(Schema.String),
    });

    const number = Filters.Picker.Number({
      label: "Number",
      map: identity,
      unmap: Schema.decodeUnknownOption(Schema.Finite),
    });

    expectTypeOf(text.map).returns.toEqualTypeOf<Option.Option<string>>();
    expectTypeOf(number.map).returns.toEqualTypeOf<Option.Option<number>>();
    expect(text.map("alpha")).toEqual(Option.some("alpha"));
    expect(text.unmap("alpha")).toEqual(Option.some("alpha"));
    expect(number.map("42")).toEqual(Option.none());

    for (const def of [
      {
        id,
        title: "Text",
        prop_type: "text" as const,
        prop_default: Model.PropValue.cases.text.make({ val: "default" }),
      },
      {
        id,
        title: "Number",
        prop_type: "number" as const,
        prop_default: Model.PropValue.cases.number.make({ val: 42 }),
      },
      {
        id,
        title: "Date",
        prop_type: "date" as const,
        prop_default: Model.PropValue.cases.date.make({ val: "2026-12-07" }),
      },
      {
        id,
        title: "Link",
        prop_type: "link" as const,
        prop_default: Model.PropValue.cases.link.make({ val: other }),
        prop_targets: [Model.makeTargetFilterExpr.cmp({ val: ["_tag", "=", "note"] })],
      },
    ]) {
      const entry = Filters.property(def).entries[0]!;
      expect(entry.picker?.defaultValue).toBe(def.prop_default.val);
      expect(Option.flatMap(entry.select(def.prop_default.val), entry.selection)).toEqual(
        Option.some(def.prop_default.val),
      );
    }

    const dateEntry = Filters.property({
      id,
      title: "Due",
      prop_type: "date",
      prop_default: null,
    }).entries[0]!;

    const due = Option.getOrThrow(dateEntry.select("2026-12-07"));
    expect(Filters.renderLabel(Option.getOrThrow(dateEntry.getLabel(due)), () => "Due")).toBe(
      "Due is 2026-12-07",
    );
    expect(dateEntry.select("2026-12-07T10:00:00")).toEqual(Option.none());
    expect(dateEntry.select("2025-02-29")).toEqual(Option.none());

    const outgoing = Model.makeTargetFilterExpr.cmp({
      val: [["link", "->", id], "exists", true],
    });

    const group = Option.getOrThrow(registry.findGroup(outgoing));
    expect(group.entries[0]!.selection(outgoing)).toEqual(Option.some(id));
  });

  it("rejects invalid scalar values without coercion or throwing", () => {
    const number = Filters.Picker.Number({
      label: "Number",
      map: (val) => Model.PropValue.cases.number.make({ val }),
      unmap: (value) => {
        return Option.map(
          Schema.decodeUnknownOption(Model.PropValue.cases.number)(value),
          (value) => value.val,
        );
      },
    });

    for (const value of ["42", "", true, undefined, NaN, Infinity, -Infinity]) {
      expect(number.map(value)).toEqual(Option.none());
    }

    for (const value of ["42", "", true]) {
      expect(number.unmap(value)).toEqual(Option.none());
    }

    const zero = Model.PropValue.cases.number.make({ val: 0 });
    expect(number.map(0)).toEqual(Option.some(zero));
    expect(number.unmap(zero)).toEqual(Option.some(0));
    expect(Filters.property(BuiltinAttrs.date).entries[0]!.select("not a date")).toEqual(
      Option.none(),
    );
    expect(Filters.enumOptions.select(42)).toEqual(Option.none());
  });

  it("requires a configured choice in both mapping directions", () => {
    const choices = Filters.Picker.Choices<boolean>({
      label: "False only",
      map: identity,
      unmap: Schema.decodeUnknownOption(Schema.Boolean),
      groups: [{ label: "Values", choices: [{ label: "False", value: false }] }],
    });

    expect(choices.map(false)).toEqual(Option.some(false));
    expect(choices.unmap(false)).toEqual(Option.some(false));

    for (const value of [true, "false", 0, undefined]) {
      expect(choices.map(value)).toEqual(Option.none());
    }

    for (const value of [true, "false", Model.PropValue.cases.bool.make({ val: false })]) {
      expect(choices.unmap(value)).toEqual(Option.none());
    }
  });

  it("propagates failed prefill without erasing the stored expression", () => {
    const restricted = Filters.comparison({
      when: ["body", "contains", Match.string],
      make: (value: string) => ["body", "contains", value] as const,
      getLabel: ([, , value]) => Filters.Label.Literal({ val: value }),
      picker: Filters.Picker.Text({
        label: "Non-empty text",
        map: identity,
        unmap: Schema.decodeUnknownOption(Schema.NonEmptyString),
      }),
    });

    const expression = restricted.make("");

    const custom = Filters.create({
      groups: [Filters.group({ label: "Text", entries: [restricted] })],
      aliases: [],
    });

    expect(restricted.selection(expression)).toEqual(Option.none());
    expect(custom.findGroup(expression)).toEqual(Option.none());
    expect(Filters.updateGroup([expression], [], identity)).toEqual([expression]);
    expect(Filters.removeExpression([expression], [0])).toEqual([]);
  });

  it("collects both record dependencies and renders builtins without record lookup", () => {
    const label = Filters.Label.Parts({
      val: [
        Filters.Label.Record({ id, val: identity }),
        Filters.Label.Literal({ val: " is " }),
        Filters.Label.Value({ val: Model.PropValue.cases.enum.make({ val: other }) }),
      ],
    });

    expect(Filters.labelRecords(label)).toEqual([id, other]);
    expect(Filters.renderLabel(label, (record) => (record === id ? "Priority" : "High"))).toBe(
      "Priority is High",
    );
    expect(
      Filters.renderLabel(
        Filters.Label.Record({ id: BuiltinAttrs.archivedId, val: identity }),
        () => "wrong",
      ),
    ).toBe("Archived");
  });

  it("round-trips registry output through canonical URL and target codecs", () => {
    const filter = [
      Model.makeTargetFilterExpr.cmp({ val: ["_tag", "=", "note"] }),
      Model.makeTargetFilterExpr.not({ val: Filters.enumOptions.make(id) }),
      Filters.aliases.unarchived.make(),
    ];

    expect(Schema.decodeOption(Model.TargetFilter)(filter)).toEqual(Option.some(filter));
    const codec = Schema.fromJsonString(RecordSearch.Schema);

    const settings = Schema.decodeOption(RecordSearch.Schema)({
      panes: [PaneSchema.make.stream({ filter })],
    });

    expect(Option.isSome(settings)).toBe(true);
    const encoded = Option.flatMap(settings, Schema.encodeOption(codec));
    expect(Option.flatMap(encoded, Schema.decodeOption(codec))).toEqual(settings);
    expect(JSON.stringify(settings)).not.toContain("family");
  });

  it("registers saved presets only in stream registries with live record labels", () => {
    const singleExpr = expr.cmp({ val: ["_tag", "=", "note"] });

    const multiFilter = [
      expr.cmp({ val: ["_tag", "=", "note"] }),
      Filters.aliases.unarchived.make(),
    ];

    expect(Filters.presetExpression([])).toEqual(Option.none());
    expect(Filters.presetExpression([singleExpr])).toEqual(Option.some(singleExpr));
    expect(Filters.presetExpression(multiFilter)).toEqual(
      Option.some(expr.and({ val: multiFilter })),
    );

    const withPresets = Filters.forStreams(registry, [
      { id, title: "Inbox", preset_filter: multiFilter, preset_default: false },
      { id: other, title: "Empty", preset_filter: [], preset_default: false },
    ]);

    const presetExpr = Option.getOrThrow(Filters.presetExpression(multiFilter));
    expect(registry.findGroup(presetExpr)).toEqual(Option.none());

    const group = Option.getOrThrow(withPresets.findGroup(presetExpr));
    expect(Filters.renderLabel(group.label)).toBe("Saved presets");
    expect(group.entries).toHaveLength(1);

    const label = Option.getOrThrow(withPresets.getLabel(presetExpr));
    expect(Filters.labelRecords(label)).toEqual([id]);
    expect(Filters.renderLabel(label, () => "Inbox")).toBe("Inbox");
    const negated = Filters.negate(presetExpr);
    expect(withPresets.findGroup(negated)).toEqual(Option.some(group));
    const excluded = Option.getOrThrow(withPresets.getLabel(negated));
    expect(Filters.labelRecords(excluded)).toEqual([id]);
    expect(Filters.renderLabel(excluded, () => "Inbox")).toBe("NOT Inbox");
  });

  it("declares choice icons explicitly only on presence and validity choices", () => {
    const streams = Filters.forStreams(registry);

    const choicesByLabel = (groupLabel: string) => {
      const group = streams.groups.find((g) => Filters.renderLabel(g.label) === groupLabel);

      return (group?.entries ?? []).flatMap((entry) => {
        return entry.picker && Predicate.isTagged(entry.picker, "Choices")
          ? entry.picker.groups.flatMap((choiceGroup) => choiceGroup.choices)
          : [];
      });
    };

    expect(choicesByLabel("Title").map(({ label, icon }) => ({ label, icon }))).toEqual([
      { label: "Is set", icon: "set" },
      { label: "Is unset", icon: "unset" },
    ]);

    expect(choicesByLabel("Archived").map(({ label, icon }) => ({ label, icon }))).toEqual([
      { label: "True", icon: undefined },
      { label: "False", icon: undefined },
      { label: "Is set", icon: "set" },
      { label: "Is unset", icon: "unset" },
      { label: "Is valid", icon: "valid" },
      { label: "Is invalid", icon: "invalid" },
    ]);

    expect(choicesByLabel("Record kind").every(({ icon }) => icon === undefined)).toBe(true);
    expect(choicesByLabel("Links to")).toEqual([]);
    expect(choicesByLabel("Links from")).toEqual([]);
    expect(choicesByLabel("Rule violations")).toEqual([]);
  });
});
