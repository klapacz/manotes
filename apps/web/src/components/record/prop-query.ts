import * as Model from "@manotes/model";
import { RecordFormat } from "@manotes/shared/record/format";
import { Attrs } from "@manotes/shared/attrs.service";
import type { RecordRepo } from "@manotes/shared/record.repo";
import { EnumOptionRepo } from "@manotes/shared/enum-option.repo";
import { Match, Option, pipe, Schema, Stream, String, Types } from "effect";
import { DateSuggestions } from "../../lib/date-suggestions";
import { MenuQuery } from "../../lib/menu-query";
import { QueryEngine } from "../../lib/query-engine";
import type { Picker } from "../ui/picker";
import { RecordQuery } from "./record-query";

export const editableTypes = ["bool", "number", "text", "date", "link", "enum"] as const;

export type EditableType = (typeof editableTypes)[number];

export type Def = Model.PropDef<EditableType>;

export const editableDef = Match.type<Model.PropDef>().pipe(
  Match.when({ prop_type: Match.is(...editableTypes) }, (def) => def),
  Match.result,
);

type Choice = Picker.Choice & { propVal: Model.PropValue };

export function values(opts: {
  propId: Model.RecordId;
  type: EditableType;
  targets: Model.TargetFilter | undefined;
  defaultValue: Option.Option<Model.PropValue>;
}): QueryEngine.Query<Choice, unknown, RecordRepo.Service | EnumOptionRepo.Service> {
  return Match.value(opts.type).pipe(
    Match.when("bool", () => {
      return boolQuery({
        defaultValue: opts.defaultValue.pipe(Option.filter(Model.PropValue.guards.bool)),
      });
    }),
    Match.when("number", () => {
      return numberQuery({
        defaultValue: opts.defaultValue.pipe(Option.filter(Model.PropValue.guards.number)),
      });
    }),
    Match.when("text", () => {
      return textQuery({
        defaultValue: opts.defaultValue.pipe(Option.filter(Model.PropValue.guards.text)),
      });
    }),
    Match.when("date", () => {
      return dateQuery({
        defaultValue: opts.defaultValue.pipe(Option.filter(Model.PropValue.guards.date)),
      });
    }),
    Match.when("link", () => {
      return linkQuery({
        targets: opts.targets,
        defaultValue: opts.defaultValue.pipe(Option.filter(Model.PropValue.guards.link)),
      });
    }),
    Match.when("enum", () => {
      return enumQuery({
        propId: opts.propId,
        defaultValue: opts.defaultValue.pipe(Option.filter(Model.PropValue.guards.enum)),
      });
    }),
    Match.exhaustive,
  );
}

export function targets(def: Def): Model.TargetFilter | undefined {
  if (def.prop_type !== "link") return undefined;

  return def.prop_targets ?? undefined;
}

export function enumQuery(opts: {
  propId: Model.RecordId;
  defaultValue: Option.Option<Types.ExtractTag<Model.PropValue, "enum">>;
}): QueryEngine.Query<Choice, unknown, EnumOptionRepo.Service> {
  return (request) => {
    return Stream.unwrap(
      EnumOptionRepo.Service.useSync(
        (repo) => repo.listOptions({ enum_parent: opts.propId }).stream,
      ),
    ).pipe(
      Stream.map((options) => {
        return options.flatMap((option) => {
          const label = RecordFormat.queryLabel(option, request.text);
          const score = QueryEngine.score({ text: request.text, label });

          if (!score) return [];

          const propVal = Model.PropValue.cases.enum.make({ val: option.id });

          return [
            {
              score,
              value: {
                value: option.id,
                label,
                propVal,
                detail: Option.contains(opts.defaultValue, propVal) ? () => "Default" : undefined,
              },
            },
          ];
        });
      }),
    );
  };
}

export function linkQuery(opts: {
  targets: Model.TargetFilter | undefined;
  defaultValue: Option.Option<Types.ExtractTag<Model.PropValue, "link">>;
}) {
  const query = RecordQuery.scoped({ filter: opts.targets ?? [] });

  return QueryEngine.map(query, (record) => {
    const propVal = Model.PropValue.cases.link.make({ val: record.value });
    const isDefault = opts.defaultValue.pipe(Option.contains(propVal));

    return {
      ...record,
      propVal,
      detail: isDefault ? () => "Default" : undefined,
    };
  });
}

export function boolQuery(opts: {
  defaultValue: Option.Option<Types.ExtractTag<Model.PropValue, "bool">>;
}) {
  return MenuQuery.choices(() => {
    return [true, false].map((val) => {
      const propVal = Model.PropValue.cases.bool.make({ val });
      const label = RecordFormat.propValueLabel(propVal);
      const isDefault = opts.defaultValue.pipe(Option.contains(propVal));

      return {
        value: label,
        label,
        propVal,
        detail: isDefault ? () => "Default" : undefined,
      };
    });
  });
}

export function numberQuery(opts: {
  defaultValue: Option.Option<Types.ExtractTag<Model.PropValue, "number">>;
}): QueryEngine.Query<Choice> {
  return (request) => {
    return Stream.sync(() => {
      return pipe(
        request.text,
        String.trim,
        Option.liftPredicate(String.isNonEmpty),
        Option.match({ onNone: () => opts.defaultValue, onSome: parseNumber }),
        Option.map((propVal) => {
          const label = RecordFormat.propValueLabel(propVal);
          const isDefault = opts.defaultValue.pipe(Option.contains(propVal));

          return [
            {
              score: 1,
              value: {
                value: label,
                label,
                propVal,
                detail: isDefault ? () => "Default" : undefined,
              },
            },
          ];
        }),
        Option.getOrElse(() => []),
      );
    });
  };
}

export function textQuery(opts: {
  defaultValue: Option.Option<Types.ExtractTag<Model.PropValue, "text">>;
}): QueryEngine.Query<Choice> {
  return (request) => {
    return Stream.sync(() => {
      return pipe(
        request.text,
        Option.liftPredicate(String.isNonEmpty),
        Option.match({
          onNone: () => opts.defaultValue,
          onSome: (val) => Option.some(Model.PropValue.cases.text.make({ val })),
        }),
        Option.map((propVal) => {
          const label = RecordFormat.propValueLabel(propVal);
          const isDefault = opts.defaultValue.pipe(Option.contains(propVal));

          return [
            {
              // Free-text accepts any query, so keep it below concrete matches in combined pickers.
              score: String.isNonEmpty(request.text) ? 0.2 : 1,
              value: {
                value: label,
                label,
                propVal,
                detail: isDefault ? () => "Default" : undefined,
              },
            },
          ];
        }),
        Option.getOrElse(() => []),
      );
    });
  };
}

export function dateQuery(opts: {
  defaultValue: Option.Option<Types.ExtractTag<Model.PropValue, "date">>;
}): QueryEngine.Query<Choice> {
  const fallback = Option.getOrUndefined(Option.map(opts.defaultValue, ({ val }) => val));

  return QueryEngine.map(DateSuggestions.withDefault(fallback), (date) => {
    const propVal = Model.PropValue.cases.date.make({ val: date.id });

    return {
      value: date.id,
      label: date.title,
      propVal,
      detail: Option.contains(opts.defaultValue, propVal) ? () => "Default" : undefined,
    };
  });
}

export function parseNumber(text: string) {
  return pipe(
    text,
    String.trim,
    Option.liftPredicate(String.isNonEmpty),
    Option.flatMap(Schema.decodeOption(Schema.FiniteFromString)),
    Option.map((val) => Model.PropValue.cases.number.make({ val })),
  );
}

export function stateLabel(state: Attrs.ValueState<Model.PropValue>): string {
  return Match.value(state).pipe(
    Match.tag("Unset", () => "Choose"),
    Match.tag("Valid", ({ value }) => RecordFormat.propValueLabel(value)),
    Match.tag("Invalid", ({ value }) => {
      return Option.fromNullishOr(value).pipe(
        Option.map(RecordFormat.propValueLabel),
        Option.map((label) => `Invalid: ${label}`),
        Option.getOrElse(() => "Invalid"),
      );
    }),
    Match.exhaustive,
  );
}

export * as PropQuery from "./prop-query";
