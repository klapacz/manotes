import * as Model from "@manotes/model";
import { Schema } from "effect";
import { expect, it } from "vite-plus/test";
import * as Api from "../src/index";
import { McpRelay } from "../src/mcp/relay";

it("rejects writable main and read-only client requests", () => {
  const decode = Schema.decodeSync(McpRelay.RequestPayloadFromJson);

  for (const target of [McpRelay.main, McpRelay.client]) {
    const invalid = { ...target, readonly: !target.readonly };
    const request = JSON.stringify({ target: invalid, source: "await api.list()" });
    expect(() => decode(request)).toThrow();
  }
});

it("decodes sandbox edits with plain string IDs", () => {
  const value = Model.PropValue.cases.date.make({ val: "2024-02-29" });

  const edit = ["note", [{ kind: "prop.set", propId: "builtin:date", value }]] satisfies Parameters<
    Api.Methods["editRecord"]
  >;

  expect(Schema.decodeUnknownSync(Api.EditRecordArgs)(edit)).toEqual(edit);
});

it("allows nested violation checks in list queries but rejects them in rule targets", () => {
  const expr = Model.makeFilterExpr;
  const filter = [expr.or({ val: [expr.cmp({ val: ["rules", "violation", true] })] })];

  expect(Schema.is(Api.ListArgs)([{ filter }])).toBe(true);
  expect(Schema.is(Model.TargetFilter)(filter)).toBe(false);
});
