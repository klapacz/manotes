import * as Model from "@manotes/model";
import { Filters } from "@manotes/shared/record/filters";
import { Option } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { FilterActions } from "./filter-actions";

const filters = Filters.forStreams(Filters.builtin);

const body = Filters.body.make("project");

const draft = Filters.body.make("draft");

const unarchived = Filters.aliases.unarchived.make();

describe("live body search", () => {
  it("adds, edits and clears the search without changing other conditions", () => {
    const group = Model.makeFilterExpr.or({ val: [draft, body] });
    const initial = [unarchived, Filters.negate(draft), group];
    const search = FilterActions.bodySearch(initial);
    expect(search.text).toBeUndefined();
    const open = FilterActions.bodySearch(search.change(""));
    expect(open.text).toBe("");
    expect(open.change(undefined)).toEqual(initial);
    const next = FilterActions.bodySearch(open.change("pro"));
    expect(next.text).toBe("pro");
    const updated = next.change("project");
    expect(updated).toEqual([...initial, body]);
    expect(FilterActions.bodySearch(updated).change(undefined)).toEqual(initial);
  });

  it("leaves additional body conditions in place", () => {
    const search = FilterActions.bodySearch([body, unarchived, draft]);
    expect(search.text).toBe("project");
    expect(search.change(undefined)).toEqual([unarchived, draft]);
  });
});

describe("filter picker actions", () => {
  it("finds and clears an excluded body filter from the body shortcut", () => {
    const picker = open([unarchived, Filters.negate(draft)]);
    const group = Option.getOrThrow(filters.findGroup(Filters.body.make("")));
    picker.groups.get(group)![0]!.clear();
    expect(picker.result()).toEqual([unarchived]);
  });

  it("targets the selected condition when a group has multiple matches", () => {
    const initial = [body, unarchived, Filters.negate(draft)];
    const group = Option.getOrThrow(filters.findGroup(body));
    const picker = open(initial);
    picker.groups.get(group)![1]!.negate();
    expect(picker.result()).toEqual([body, unarchived, draft]);

    const other = open(initial);
    other.groups.get(group)![1]!.clear();
    expect(other.result()).toEqual([body, unarchived]);
  });

  it("keeps the parent negation when clearing a nested condition", () => {
    const children = [body, draft];
    const group = Model.makeFilterExpr.or({ val: children });
    const picker = open([unarchived, Filters.negate(group)], children, [1]);
    picker.targets[0]!.clear();
    expect(picker.result()).toEqual([unarchived, Filters.negate(draft)]);
  });

  it("restores the implicit AND when removing negation from the whole stream", () => {
    const picker = open(Filters.negateRoot([body, unarchived]));
    picker.targets[0]!.negate();
    expect(picker.result()).toEqual([body, unarchived]);
  });
});

function open(filter: Model.Filter, expressions = filter, path: readonly number[] = []) {
  let result = filter;

  const targets = FilterActions.targets({
    expressions,
    path,
    onChange: (path, update) => {
      result = Filters.updateGroup(result, path, update);
    },
    onRemove: (path) => {
      result = Filters.removeExpression(result, path);
    },
  });

  return { targets, groups: FilterActions.grouped(filters, targets), result: () => result };
}
