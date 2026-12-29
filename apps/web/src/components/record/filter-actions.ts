import type * as Model from "@manotes/model";
import { Filters } from "@manotes/shared/record/filters";
import { Array, Option } from "effect";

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
