import * as Model from "@manotes/model";
import { Option, Predicate, Result, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { BuiltinAttrs } from "../builtin-attrs";
import { PaneSchema } from "./pane.schema";
import { StreamSettings } from "./stream-settings";
import { Filters } from "./filters";
import { RecordSearch } from "./search";

const expr = Model.makeFilterExpr;

const parent = Model.RecordId.make("priority");

describe("canonical stream settings", () => {
  it("defaults missing filters to empty and leaves omitted panes undefined", () => {
    const decode = Schema.decodeUnknownSync(PaneSchema.Pane);
    expect(decode(PaneSchema.make.stream({}))).toMatchObject({
      ...StreamSettings.defaultDisplay,
      filter: [],
    });
    expect(decode(PaneSchema.make.stream({ filter: [] }))).toMatchObject({ filter: [] });
    expect(Schema.decodeUnknownSync(RecordSearch.Schema)({}).panes).toBeUndefined();
    expect(() => {
      return decode(JSON.parse('{"_tag":"stream","filter":{"type":{"_tag":"notes"}}}'));
    }).toThrow();
  });

  it("round-trips all three stream identities in URLs", () => {
    const codec = Schema.fromJsonString(RecordSearch.Schema);

    const input = {
      panes: [
        PaneSchema.make.system({ id: PaneSchema.systemId.files }),
        PaneSchema.make.preset({ id: Model.RecordId.make(PaneSchema.systemId.files) }),
        PaneSchema.make.stream({}),
      ],
    };

    const search = Schema.decodeUnknownSync(RecordSearch.Schema)(input);
    expect(Schema.decodeSync(codec)(Schema.encodeSync(codec)(search))).toEqual(search);
    expect(search.panes?.map((pane) => pane._tag)).toEqual(["system", "preset", "stream"]);
  });

  it("keeps source only on independent streams", () => {
    const source = PaneSchema.Source.cases.preset.make({ id: parent });
    const pane = PaneSchema.make.stream({ source, filter: [Filters.aliases.unarchived.make()] });

    const search = Schema.decodeUnknownSync(RecordSearch.Schema)({
      panes: [
        { ...PaneSchema.make.preset({ id: parent }), source },
        { ...PaneSchema.make.system({ id: PaneSchema.systemId.files }), source },
        pane,
      ],
    });

    expect(search.panes?.[0]).not.toHaveProperty("source");
    expect(search.panes?.[1]).not.toHaveProperty("source");
    expect(search.panes?.[2]).toMatchObject({ source });
  });

  it("round-trips nested expressions and source in URLs", () => {
    const schema = Schema.fromJsonString(RecordSearch.Schema);

    const value = Schema.decodeUnknownSync(RecordSearch.Schema)({
      panes: [
        PaneSchema.make.stream({
          filter: [
            expr.or({
              val: [expr.cmp({ val: ["_tag", "=", "note"] }), Filters.enumOptions.make(parent)],
            }),
          ],
          source: PaneSchema.Source.cases.prop.make({ id: parent }),
        }),
      ],
    });

    expect(Schema.decodeSync(schema)(Schema.encodeSync(schema)(value))).toEqual(value);
  });

  it("recognizes the complete ordered enum parent group", () => {
    const options = Filters.enumOptions.make(parent);
    expect(Filters.enumOptions.match(options)).toEqual(Result.succeed(parent));

    if (!Predicate.isTagged(options, "and")) throw new Error("Expected enum group");

    const unmatched = [
      expr.cmp({ val: ["_tag", "=", "note"] }),
      expr.and({ val: [options] }),
      expr.and({ val: [...options.val, Filters.aliases.unarchived.make()] }),
      expr.and({ val: [...options.val].reverse() }),
      expr.and({ val: [options, options.val[1]!, options.val[2]!] }),
    ];

    for (const expression of unmatched) {
      expect(Filters.enumOptions.match(expression)).toEqual(Result.fail(expression));
    }
  });

  it("derives display defaults and ignores OR and NOT when prefilling", () => {
    expect(StreamSettings.changedDisplay({ ...StreamSettings.defaultDisplay, filter: [] })).toEqual(
      [],
    );
    expect(StreamSettings.changedDisplay(StreamSettings.systemStreams.properties)).toEqual([
      "sort",
    ]);
    expect(
      StreamSettings.requiredComparisons([
        expr.cmp({ val: ["_tag", "=", "note"] }),
        expr.cmp({ val: ["title", "exists", false] }),
        expr.not({ val: expr.and({ val: [Filters.body.make("excluded")] }) }),
        expr.or({
          val: [
            expr.cmp({
              val: [
                ["prop", BuiltinAttrs.dateId],
                "=",
                Model.PropValue.cases.date.make({ val: "2026-10-15" }),
              ],
            }),
          ],
        }),
      ]),
    ).toEqual([
      ["_tag", "=", "note"],
      ["title", "exists", false],
    ]);
  });

  it("retains violation in stream filters but rejects it in saved target filters", () => {
    for (const target of ["rules", "props", ["prop", parent], ["rule", parent]] as const) {
      const filter = [expr.and({ val: [expr.cmp({ val: [target, "violation", true] })] })];
      const negated = [expr.not({ val: expr.or({ val: filter }) })];
      expect(Schema.decodeSync(Model.Filter)(negated)).toEqual(negated);
      expect(Schema.is(Model.TargetFilter)(negated)).toBe(false);
      expect(Schema.decodeSync(Model.Filter)(filter)).toEqual(filter);
      expect(() => Schema.decodeUnknownSync(Model.TargetFilter)(filter)).toThrow();
      expect(Schema.is(Model.FilterCmp)([target, "violation", false])).toBe(
        !Predicate.isString(target) && target[0] === "prop",
      );
      expect(Schema.is(Model.FilterCmp)([target, "invalid", true])).toBe(false);
    }
  });

  it("reads the first required values and skips OR branches", () => {
    const optional = expr.or({
      val: [
        expr.cmp({ val: ["body", "contains", "optional"] }),
        expr.cmp({
          val: [
            ["prop", BuiltinAttrs.dateId],
            "=",
            Model.PropValue.cases.date.make({ val: "2026-10-14" }),
          ],
        }),
        expr.cmp({ val: ["_tag", "=", "prop"] }),
      ],
    });

    const filter = [
      optional,
      expr.and({
        val: [
          expr.cmp({ val: ["_tag", "=", "note"] }),
          expr.cmp({ val: ["body", "contains", "alpha"] }),
          expr.cmp({
            val: [
              ["prop", BuiltinAttrs.dateId],
              "=",
              Model.PropValue.cases.date.make({ val: "2026-10-15" }),
            ],
          }),
        ],
      }),
      expr.cmp({ val: ["body", "contains", "beta"] }),
    ];

    expect(StreamSettings.firstSearch(filter)).toEqual(Option.some("alpha"));
    expect(StreamSettings.firstDate(filter)).toEqual(Option.some("2026-10-15"));
    expect(StreamSettings.firstTag(filter)).toEqual(Option.some("note"));

    for (const empty of [[], [optional]]) {
      expect(StreamSettings.firstSearch(empty)).toEqual(Option.none());
      expect(StreamSettings.firstDate(empty)).toEqual(Option.none());
      expect(StreamSettings.firstTag(empty)).toEqual(Option.none());
    }
  });

  it("collects required outgoing targets in order and exposes the first one", () => {
    const other = Model.RecordId.make("other");

    const filter = [
      expr.or({ val: [expr.cmp({ val: [["link", "->", other], "exists", true] })] }),
      expr.cmp({ val: [["link", "<-", other], "exists", true] }),
      expr.and({ val: [expr.cmp({ val: [["link", "->", parent], "exists", true] })] }),
      expr.cmp({ val: [["link", "->", other], "exists", true] }),
    ];

    expect(StreamSettings.linksTo(filter)).toEqual([parent, other]);
    expect(StreamSettings.firstLinkTo(filter)).toEqual(Option.some(parent));
    expect(StreamSettings.linksTo([])).toEqual([]);
    expect(StreamSettings.firstLinkTo([])).toEqual(Option.none());
  });
});
