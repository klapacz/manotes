import { Predicate, Struct, type Types } from "effect";
import type { Table } from "effect-qb";
import type { DBPredicates } from "./db.predicates.internal";

export type Make<
  T extends Table.AnyTable,
  Columns extends keyof Table.SelectOf<T>,
  Extra extends object = object,
> = Types.Simplify<
  { readonly [K in Columns]: NonNullable<Table.SelectOf<T>[K]> } & Readonly<Required<Extra>>
>;

export type Optional<Fields extends object> = Partial<Fields>;

export type OptionalExcept<Fields extends object, Keys extends keyof Fields> = Types.Simplify<
  Partial<Fields> & Required<Pick<Fields, Keys>>
>;

type Handlers<Fields extends object, Source extends string> = {
  [K in keyof Fields]-?: (value: Exclude<Fields[K], undefined>) => DBPredicates.Predicate<Source>;
};

export function whenDefined<Fields extends object, Source extends string>(
  filter: Fields,
  handlers: Handlers<NoInfer<Fields>, Source>,
) {
  const conditions: DBPredicates.Predicate<Source>[] = [];

  for (const key of Struct.keys(handlers)) {
    const value = filter[key];

    if (Predicate.isNotUndefined(value)) conditions.push(handlers[key](value));
  }

  return conditions;
}

export * as Filters from "./db.filters";
