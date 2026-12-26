import { Effect, Option } from "effect";
import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import { EffectTag } from "./tag";

describe("EffectTag.expect", () => {
  it("narrows the union and returns the original value", () => {
    const value = Option.some(42);
    const input = Effect.succeed(value);
    const result = input.pipe(EffectTag.expect("Some"));

    expectTypeOf(result).toEqualTypeOf<
      Effect.Effect<Option.Some<number>, EffectTag.UnexpectedTagError>
    >();
    expect(Effect.runSync(result)).toBe(value);

    // @ts-expect-error Only tags in the input union are valid.
    input.pipe(EffectTag.expect("Other"));
  });

  it("reports the expected and actual tags on mismatch", () => {
    const result = Effect.succeed(Option.none()).pipe(EffectTag.expect("Some"));
    const error = Effect.runSync(Effect.flip(result));

    expect(error).toBeInstanceOf(EffectTag.UnexpectedTagError);
    expect(error).toMatchObject({ expected: "Some", actual: "None" });
    expect(error.message).toBe('Expected tag "Some", received "None"');
  });

  it("preserves upstream failures", () => {
    const input: Effect.Effect<Option.Option<number>, string> = Effect.fail("offline");
    const result = input.pipe(EffectTag.expect("Some"));

    expectTypeOf(result).toEqualTypeOf<
      Effect.Effect<Option.Some<number>, string | EffectTag.UnexpectedTagError>
    >();
    expect(Effect.runSync(Effect.flip(result))).toBe("offline");
  });
});
