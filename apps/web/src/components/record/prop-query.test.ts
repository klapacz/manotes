import { PropValidation } from "@manotes/shared/prop-validation";
import { AttrsSchema } from "@manotes/shared/attrs.schema";
import { Attrs } from "@manotes/shared/attrs.service";
import { Effect, Option, Stream } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { PropQuery } from "./prop-query";

it("formats unset, valid, and invalid property states without raw JSON", () => {
  const value = AttrsSchema.PropVal.cases.number.make({ val: 1234 });

  expect(PropQuery.stateLabel(Attrs.ValueState.Unset())).toBe("Choose");
  expect(PropQuery.stateLabel(Attrs.ValueState.Invalid<never, AttrsSchema.PropVal>({}))).toBe(
    "Invalid",
  );

  const valid = PropValidation.valueState({
    type: Option.some("number"),
    value: Option.some(value),
  });

  expect(valid).toEqual(Attrs.ValueState.Valid({ value }));
  expect(PropQuery.stateLabel(valid)).toBe("1234");

  const invalid = PropValidation.valueState({
    type: Option.some("bool"),
    value: Option.some(value),
  });

  expect(invalid).toEqual(Attrs.ValueState.Invalid({ value }));
  expect(PropQuery.stateLabel(invalid)).toBe("Invalid: 1234");

  const bool = AttrsSchema.PropVal.cases.bool.make({ val: false });
  expect(PropQuery.stateLabel(Attrs.ValueState.Valid({ value: bool }))).toBe("False");
  expect(PropValidation.valueState({ type: Option.some("bool"), value: Option.none() })).toEqual(
    Attrs.ValueState.Unset(),
  );
  expect(PropValidation.valueState({ type: Option.none(), value: Option.some(value) })).toEqual(
    Attrs.ValueState.Invalid({ value }),
  );
  expect(PropValidation.valueState({ type: Option.none(), value: Option.none() })).toEqual(
    Attrs.ValueState.Unset(),
  );
});

describe("number property choices", () => {
  it.each(["0", "-7.5", " 1.25 ", "1e3"])("accepts finite numeric input %s", async (text) => {
    const matches = Option.getOrThrow(
      await Effect.runPromise(
        PropQuery.numberQuery({ defaultValue: Option.none() })({ text }).pipe(
          Stream.runHead,
          Effect.scoped,
        ),
      ),
    );

    expect(matches).toHaveLength(1);
    expect(matches[0]?.value.propVal).toEqual(
      AttrsSchema.PropVal.cases.number.make({ val: Number(text) }),
    );
  });

  it.each(["", "  ", "seven", "7 hours", "NaN", "Infinity", "1e999"])(
    "rejects %s",
    async (text) => {
      expect(Option.isNone(PropQuery.parseNumber(text))).toBe(true);

      const matches = Option.getOrThrow(
        await Effect.runPromise(
          PropQuery.numberQuery({ defaultValue: Option.none() })({ text }).pipe(
            Stream.runHead,
            Effect.scoped,
          ),
        ),
      );

      expect(matches).toEqual([]);
    },
  );

  it("offers a zero default without input", async () => {
    const matches = Option.getOrThrow(
      await Effect.runPromise(
        PropQuery.numberQuery({
          defaultValue: Option.some(AttrsSchema.PropVal.cases.number.make({ val: 0 })),
        })({ text: "" }).pipe(Stream.runHead, Effect.scoped),
      ),
    );

    expect(matches[0]?.value.propVal).toEqual(AttrsSchema.PropVal.cases.number.make({ val: 0 }));
    expect(matches[0]?.value.detail?.()).toBe("Default");
  });

  it("does not offer the default for invalid input", async () => {
    const matches = Option.getOrThrow(
      await Effect.runPromise(
        PropQuery.numberQuery({
          defaultValue: Option.some(AttrsSchema.PropVal.cases.number.make({ val: 7 })),
        })({ text: "seven" }).pipe(Stream.runHead, Effect.scoped),
      ),
    );

    expect(matches).toEqual([]);
  });
});

describe("text property choices", () => {
  it.each(["project", "  keep spaces  ", "O'Reilly", "日本語"])(
    "preserves text input %s in values and nested search results",
    async (text) => {
      const value = AttrsSchema.PropVal.cases.text.make({ val: text });

      const matches = Option.getOrThrow(
        await Effect.runPromise(
          PropQuery.textQuery({ defaultValue: Option.none() })({ text }).pipe(
            Stream.runHead,
            Effect.scoped,
          ),
        ),
      );

      expect(matches[0]?.value).toMatchObject({ value: text, label: text, propVal: value });
    },
  );

  it("keeps an empty text value distinct from unset", () => {
    const value = AttrsSchema.PropVal.cases.text.make({ val: "" });
    expect(
      PropValidation.valueState({ type: Option.some("text"), value: Option.some(value) }),
    ).toEqual(Attrs.ValueState.Valid({ value }));
    expect(PropQuery.stateLabel(Attrs.ValueState.Valid({ value }))).toBe('""');
  });

  it("offers the text default", async () => {
    const value = AttrsSchema.PropVal.cases.text.make({ val: "Inbox" });

    const matches = Option.getOrThrow(
      await Effect.runPromise(
        PropQuery.textQuery({ defaultValue: Option.some(value) })({ text: "" }).pipe(
          Stream.runHead,
          Effect.scoped,
        ),
      ),
    );

    expect(matches[0]?.value.propVal).toEqual(value);
    expect(matches[0]?.value.detail?.()).toBe("Default");
  });
});

it("uses boolean labels as choice identities and marks the matching default", async () => {
  const matches = Option.getOrThrow(
    await Effect.runPromise(
      PropQuery.boolQuery({
        defaultValue: Option.some(AttrsSchema.PropVal.cases.bool.make({ val: false })),
      })({ text: "" }).pipe(Stream.runHead, Effect.scoped),
    ),
  );

  expect(
    matches.map(({ value }) => ({
      id: value.value,
      label: value.label,
      detail: value.detail?.(),
    })),
  ).toEqual([
    { id: "True", label: "True", detail: undefined },
    { id: "False", label: "False", detail: "Default" },
  ]);
});

describe("date property choices", () => {
  it("accepts ISO and natural-language dates and rejects invalid input", async () => {
    const exact = Option.getOrThrow(
      await Effect.runPromise(
        PropQuery.dateQuery({ defaultValue: Option.none() })({ text: "2026-12-07" }).pipe(
          Stream.runHead,
          Effect.scoped,
        ),
      ),
    );

    expect(exact).toHaveLength(1);
    expect(exact[0]?.value.propVal).toEqual(
      AttrsSchema.PropVal.cases.date.make({ val: "2026-12-07" }),
    );

    const invalid = Option.getOrThrow(
      await Effect.runPromise(
        PropQuery.dateQuery({ defaultValue: Option.none() })({ text: "not a date" }).pipe(
          Stream.runHead,
          Effect.scoped,
        ),
      ),
    );

    expect(invalid).toEqual([]);
  });

  it("surfaces a non-relative default on empty search and marks matching defaults", async () => {
    const fallback = AttrsSchema.PropVal.cases.date.make({ val: "2024-02-29" });

    const empty = Option.getOrThrow(
      await Effect.runPromise(
        PropQuery.dateQuery({ defaultValue: Option.some(fallback) })({ text: "" }).pipe(
          Stream.runHead,
          Effect.scoped,
        ),
      ),
    );

    expect(empty[0]?.value.propVal).toEqual(fallback);
    expect(empty[0]?.value.detail?.()).toBe("Default");

    const searched = Option.getOrThrow(
      await Effect.runPromise(
        PropQuery.dateQuery({ defaultValue: Option.some(fallback) })({ text: "2024-02-29" }).pipe(
          Stream.runHead,
          Effect.scoped,
        ),
      ),
    );

    expect(searched).toHaveLength(1);
    expect(searched[0]?.value.propVal).toEqual(fallback);
    expect(searched[0]?.value.detail?.()).toBe("Default");
  });

  it("formats valid and invalid date states", () => {
    const value = AttrsSchema.PropVal.cases.date.make({ val: "2026-12-07" });

    expect(
      PropQuery.stateLabel(
        PropValidation.valueState({ type: Option.some("date"), value: Option.some(value) }),
      ),
    ).toBe("2026-12-07");
    expect(
      PropQuery.stateLabel(
        PropValidation.valueState({ type: Option.some("number"), value: Option.some(value) }),
      ),
    ).toBe("Invalid: 2026-12-07");
  });
});
