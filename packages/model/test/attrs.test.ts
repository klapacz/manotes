import { Schema } from "effect";
import { expect, it } from "vite-plus/test";
import * as Model from "../src/index";

it("accepts only real calendar dates without a time", () => {
  const accepts = Schema.is(Model.PlainDateString);
  expect(accepts("2024-02-29")).toBe(true);
  expect(accepts("2023-02-29")).toBe(false);
  expect(accepts("2024-04-31")).toBe(false);
  expect(accepts("2024-01-01T00:00:00Z")).toBe(false);
});
