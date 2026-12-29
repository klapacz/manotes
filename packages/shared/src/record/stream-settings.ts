import * as Model from "@manotes/model";
import { Array, Match, Option, Record, Result, Schema } from "effect";
import type { PaneSchema } from "./pane.schema";
import { Filters } from "./filters";
import { BuiltinAttrs } from "../builtin-attrs";

export type Settings = PaneSchema.StreamSettings;

export type Display = Pick<Settings, "sort" | "view">;

const cmp = Model.makeTargetFilterExpr.cmp;

export const defaultDisplay = {
  sort: "date",
  view: "full",
} as const satisfies Display;

export const defaultFilter: Model.TargetFilter = [
  cmp({ val: ["_tag", "=", "note"] }),
  Filters.aliases.unarchived.make(),
];

export const systemStreams = {
  properties: {
    filter: [cmp({ val: ["_tag", "=", "prop"] }), Filters.aliases.unarchived.make()],
    sort: "updated",
    view: "full",
  },
  rules: {
    filter: [cmp({ val: ["_tag", "=", "rule"] }), Filters.aliases.unarchived.make()],
    sort: "updated",
    view: "full",
  },
  presets: {
    filter: [cmp({ val: ["_tag", "=", "preset"] }), Filters.aliases.unarchived.make()],
    sort: "updated",
    view: "full",
  },
  clients: {
    filter: [cmp({ val: ["_tag", "=", "client"] }), Filters.aliases.unarchived.make()],
    sort: "updated",
    view: "full",
  },
  files: {
    filter: [cmp({ val: ["_tag", "=", "file"] }), Filters.aliases.unarchived.make()],
    sort: "updated",
    view: "full",
  },
} as const satisfies Record<string, Settings>;

export function enumOptionsPreset(parentId: Model.RecordId): Settings {
  return {
    filter: [Filters.enumOptions.make(parentId), Filters.aliases.unarchived.make()],
    sort: "updated",
    view: "full",
  };
}

/** Only positive, required comparisons can supply creation defaults. */
export function requiredComparisons(filter: Model.Filter): readonly Model.FilterCmp[] {
  return Array.flatMap(filter, (expression) => {
    return Match.value(expression).pipe(
      Match.tag("cmp", ({ val }) => [val]),
      Match.tag("and", ({ val }) => requiredComparisons(val)),
      Match.tag("or", "not", () => []),
      Match.exhaustive,
    );
  });
}

export function firstSearch(filter: Model.Filter): Option.Option<string> {
  return Array.findFirst(requiredComparisons(filter), (comparison) => {
    return Match.value(comparison).pipe(
      Match.when(["body", "contains", Match.string], ([, , text]) => Option.some(text)),
      Match.orElse(() => Option.none()),
    );
  });
}

export function firstDate(filter: Model.Filter): Option.Option<string> {
  return Array.findFirst(requiredComparisons(filter), (comparison) => {
    return Match.value(comparison).pipe(
      Match.when(
        [["prop", BuiltinAttrs.dateId], "=", Schema.is(Model.PropValue.cases.date)],
        ([, , date]) => Option.some(date.val),
      ),
      Match.orElse(() => Option.none()),
    );
  });
}

export function firstTag(filter: Model.Filter): Option.Option<Model.RecordTag> {
  return Array.findFirst(requiredComparisons(filter), (comparison) => {
    return Match.value(comparison).pipe(
      Match.when(["_tag", "=", Schema.is(Model.RecordTag)], ([, , tag]) => Option.some(tag)),
      Match.orElse(() => Option.none()),
    );
  });
}

export function linksTo(filter: Model.Filter): readonly Model.RecordId[] {
  return Array.filterMap(requiredComparisons(filter), (comparison) => {
    return Match.value(comparison).pipe(
      Match.when([Schema.is(Model.LinkTarget), "exists", true], ([link]) => {
        return Match.value(link).pipe(
          Match.when(["link", "->", Match.string], ([, , id]) => id),
          Match.result,
        );
      }),
      Match.orElse(() => Result.fail(comparison)),
    );
  });
}

export function firstLinkTo(filter: Model.Filter): Option.Option<Model.RecordId> {
  return Array.head(linksTo(filter));
}

export function changedDisplay(settings: Settings): (keyof Display)[] {
  return Array.filter(
    Record.keys(defaultDisplay),
    (field) => settings[field] !== defaultDisplay[field],
  );
}

export * as StreamSettings from "./stream-settings";
