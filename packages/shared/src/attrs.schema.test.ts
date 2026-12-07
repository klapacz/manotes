import { Result, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { AttrsSchema } from "./attrs.schema";

describe("Attrs defaults", () => {
  it("decodes empty attrs and constructs a record with the same defaults", () => {
    const attrs = AttrsSchema.Attrs.members[0].make({});

    expect(attrs._tag).toBe("note");
    expect(attrs.props).toEqual({});
    expect(Schema.decodeUnknownSync(AttrsSchema.Attrs)({})).toEqual(attrs);
  });

  it.each([
    ["_tag", "broken"],
    ["props", null],
  ])("does not default a malformed %s", (key, value) => {
    expect(Result.isFailure(Schema.decodeUnknownResult(AttrsSchema.Attrs)({ [key]: value }))).toBe(
      true,
    );
  });

  it("retains required fields for non-record records", () => {
    for (const tag of ["prop", "rule", "owned"]) {
      expect(Result.isFailure(Schema.decodeUnknownResult(AttrsSchema.Attrs)({ _tag: tag }))).toBe(
        true,
      );
    }
  });
});

describe("Attrs property groups", () => {
  it("decodes scalar values and rule groups together", () => {
    const props = {
      [AttrsSchema.RecordId.make("prop_id:kind")]: AttrsSchema.PropVal.cases.enum.make({
        val: AttrsSchema.RecordId.make("option_id:task"),
      }),
      [AttrsSchema.RecordId.make("rule_id:task")]: AttrsSchema.PropGroup.make({
        props: {
          [AttrsSchema.RecordId.make("prop_id:priority")]: AttrsSchema.PropVal.cases.number.make({
            val: 3,
          }),
        },
      }),
    };

    expect(Schema.decodeUnknownSync(AttrsSchema.Attrs)({ props }).props).toEqual(props);
  });

  it.each([
    '{"_tag":"group"}',
    '{"_tag":"group","props":null}',
    '{"_tag":"group","props":{"priority":{"_tag":"number","val":"high"}}}',
    '{"_tag":"group","props":{"nested":{"_tag":"group","props":{}}}}',
  ])("rejects malformed or nested groups: %s", (json) => {
    const group = JSON.parse(json);

    expect(
      Result.isFailure(Schema.decodeUnknownResult(AttrsSchema.Props)({ "rule_id:task": group })),
    ).toBe(true);
  });
});

describe("Attrs date properties", () => {
  it("decodes canonical YYYY-MM-DD date values and property definitions", () => {
    const val = AttrsSchema.PropVal.cases.date.make({ val: "2024-02-29" });
    const rawVal = JSON.parse('{"_tag":"date","val":"2024-02-29"}');
    expect(Schema.decodeUnknownSync(AttrsSchema.PropVal)(rawVal)).toEqual(val);

    const expectedDef = AttrsSchema.PropAttrs.cases.date.make({
      prop_type: "date",
      prop_default: val,
    });

    const rawDef = JSON.parse(
      '{"_tag":"prop","prop_type":"date","prop_default":{"_tag":"date","val":"2024-02-29"}}',
    );

    expect(Schema.decodeUnknownSync(AttrsSchema.Attrs)(rawDef)).toEqual(expectedDef);
  });

  it.each([
    "",
    "2025-02-29",
    "2026-12-07T10:00:00",
    "2026-12-07T10:00:00Z",
    "20261207",
    "2026-1-7",
    "not-a-date",
  ])("rejects non-canonical or invalid date value %s", (val) => {
    const raw = JSON.parse(`{"_tag":"date","val":${JSON.stringify(val)}}`);

    expect(Result.isFailure(Schema.decodeUnknownResult(AttrsSchema.PropVal)(raw))).toBe(true);
  });
});
