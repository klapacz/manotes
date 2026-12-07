import { Temporal } from "temporal-polyfill";
import { Schema } from "effect";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const isValidPlainDateString = (s: string): boolean => {
  if (!ISO_DATE_RE.test(s)) return false;

  try {
    Temporal.PlainDate.from(s, { overflow: "reject" });

    return true;
  } catch {
    return false;
  }
};

export const PlainDateString = Schema.String.pipe(
  Schema.check(
    Schema.makeFilter((value) => {
      return isValidPlainDateString(value)
        ? undefined
        : "Expected a valid ISO date string (YYYY-MM-DD)";
    }),
  ),
);

export * as TemporalSchema from "./temporal.schema";
