import { Array, Data, Effect, Filter, type Types } from "effect";

export class UnexpectedTagError extends Data.TaggedError("EffectTag.UnexpectedTagError")<{
  readonly expected: string;
  readonly actual: string;
}> {
  get message(): string {
    return `Expected tag "${this.expected}", received "${this.actual}"`;
  }
}

export const expect = <A extends { readonly _tag: string }, const Tag extends Types.Tags<A>>(
  expected: Tag,
) => {
  return <E, R>(self: Effect.Effect<A, E, R>) => {
    return Effect.filterMapOrFail(
      self,
      Filter.tagged<A, Tag>(expected),
      (value) => new UnexpectedTagError({ expected, actual: value._tag }),
    );
  };
};

export const filter = <A extends { readonly _tag: string }, const Tag extends Types.Tags<A>>(
  tag: Tag,
) => {
  return <E, R>(self: Effect.Effect<ReadonlyArray<A>, E, R>) => {
    return Effect.map(self, Array.filterMap(Filter.tagged<A, Tag>(tag)));
  };
};

export * as EffectTag from "./tag";
