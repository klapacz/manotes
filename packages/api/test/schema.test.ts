import { Schema } from "effect";
import { expect, it } from "vite-plus/test";
import * as ManotesApi from "../src/index";

it("decodes sandbox edits with plain string IDs", () => {
  const value = ManotesApi.PropValue.cases.date.make({ val: "2024-02-29" });

  const edit = ["note", [{ kind: "prop.set", propId: "builtin:date", value }]] satisfies Parameters<
    ManotesApi.Api["editRecord"]
  >;

  expect(Schema.decodeUnknownSync(ManotesApi.EditRecordArgs)(edit)).toEqual(edit);
});

it("accepts only real calendar dates without a time", () => {
  const accepts = Schema.is(ManotesApi.PlainDateString);
  expect(accepts("2024-02-29")).toBe(true);
  expect(accepts("2023-02-29")).toBe(false);
  expect(accepts("2024-04-31")).toBe(false);
  expect(accepts("2024-01-01T00:00:00Z")).toBe(false);
});

it("allows nested violation checks in list queries but rejects them in rule targets", () => {
  const expr = ManotesApi.makeFilterExpr;
  const filter = [expr.or({ val: [expr.cmp({ val: ["rules", "violation", true] })] })];

  expect(Schema.is(ManotesApi.ListArgs)([{ filter }])).toBe(true);
  expect(Schema.is(ManotesApi.TargetFilter)(filter)).toBe(false);
});
