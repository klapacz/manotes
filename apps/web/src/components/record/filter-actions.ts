import type * as Model from "@manotes/model";
import { Filters } from "@manotes/shared/record/filters";
import { Array, Option } from "effect";

export function bodySearch(filter: Model.Filter) {
  const current = Option.getOrUndefined(
    Array.findFirst(filter, (expression, index) => {
      return Option.map(Filters.body.selection(expression), (value) => ({
        index,
        text: String(value),
      }));
    }),
  );

  return {
    text: current?.text,
    change: (text: string | undefined): Model.Filter => {
      if (text === undefined) return current ? Array.remove(filter, current.index) : filter;

      const next = Filters.body.make(text);

      return current ? filter.with(current.index, next) : [...filter, next];
    },
  };
}

export type Target = {
  expression: Model.FilterExpr;
  clear: () => void;
  negate: () => void;
};

// Keep the original sibling index even when several filters use the same property.
export function targets(opts: {
  expressions: Model.Filter;
  path: readonly number[];
  onRemove: (path: readonly number[]) => void;
  onChange: (path: readonly number[], update: (siblings: Model.Filter) => Model.Filter) => void;
}): readonly Target[] {
  return Array.map(opts.expressions, (expression, index) => ({
    expression,
    clear: () => opts.onRemove([...opts.path, index]),
    negate: () => {
      opts.onChange(opts.path, (siblings) => {
        if (!opts.path.length && siblings.length === 1) return Filters.negateRoot(siblings);

        return Array.map(siblings, (child, i) => (i === index ? Filters.negate(child) : child));
      });
    },
  }));
}

export function grouped(filters: Filters.Registry, targets: readonly Target[]) {
  return Map.groupBy(targets, (target) => {
    return Option.getOrUndefined(filters.findGroup(target.expression));
  });
}

export * as FilterActions from "./filter-actions";
