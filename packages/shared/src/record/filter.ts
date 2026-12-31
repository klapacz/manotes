import * as Model from "@manotes/model";
import { Array, Equal, Match, Option, Record, Schema, pipe } from "effect";
import { Cast, Fragment, Json, Query, Table, Type } from "effect-qb";
import { Tables } from "../db.tables";
import { BuiltinAttrs } from "../builtin-attrs";
import { DBPredicates } from "../db.predicates.internal";
import type { RuleRecord } from "../rule-record.service";
import type { Attrs } from "../attrs.service";
import { RecordDateExpr } from "./date-expr.internal";
import { Filters } from "./filters";

export type Metadata = {
  readonly rules?: readonly RuleRecord.Rule[];
  readonly defs?: Attrs.Defs;
};

type RecordPredicate = DBPredicates.Predicate<"records">;

const def = Table.alias(Tables.records, "prop_def");

const saved = Table.alias(Tables.props, "saved_prop");

export function filterPredicate(filter: Model.Filter, metadata: Metadata = {}): RecordPredicate {
  // The root array is an implicit AND; an empty filter matches everything.
  return Array.reduce<Model.FilterExpr, RecordPredicate>(
    filter,
    Query.literal(true),
    (predicate, expression) => {
      return Query.and(predicate, expressionPredicate(expression, metadata));
    },
  );
}

export function titleMatchPredicate(filter: Model.Filter): RecordPredicate {
  // Ranking is deliberately simpler than filtering: any title search hit gets priority.
  return Array.reduce<Model.FilterExpr, RecordPredicate>(
    filter,
    Query.literal(false),
    (predicate, expression) => {
      const hit = Match.value(expression).pipe(
        Match.tag("and", "or", ({ val }) => titleMatchPredicate(val)),
        Match.tag("not", () => Query.literal(false)),
        Match.tag("cmp", ({ val }) => {
          return Match.value(val).pipe(
            Match.when(["body", "contains", Match.string], ([, , text]) => {
              return text === ""
                ? Query.literal(false)
                : containsPredicate(Tables.records.title, text);
            }),
            Match.orElse(() => Query.literal(false)),
          );
        }),
        Match.exhaustive,
      );

      return Query.or(predicate, hit);
    },
  );
}

export function propertyPredicate(propId: Model.RecordId, value: Model.PropValue): RecordPredicate {
  // Stored JSON and defaults need the same typed comparison.
  const comparisons = Match.value(value).pipe(
    Match.tag("number", ({ val }) => ({
      stored: Query.eq(Cast.to(Tables.props.value.val.pipe(Json.text), Type.real()), val),
      fallback: Query.eq(Cast.to(def.prop_default.val.pipe(Json.text), Type.real()), val),
    })),
    Match.tag("bool", ({ val }) => ({
      stored: Query.eq(Cast.to(Tables.props.value.val.pipe(Json.text), Type.int()), val ? 1 : 0),
      fallback: Query.eq(Cast.to(def.prop_default.val.pipe(Json.text), Type.int()), val ? 1 : 0),
    })),
    Match.tag("text", "date", "enum", "link", ({ val }) => ({
      stored: Query.eq(Tables.props.value.val.pipe(Json.text), val),
      fallback: Query.eq(def.prop_default.val.pipe(Json.text), val),
    })),
    Match.exhaustive,
  );

  // Built-ins live in the registry and need no persisted definition row.
  const builtin = BuiltinAttrs.find(propId);

  if (Option.isSome(builtin)) {
    const definition = builtin.value;

    if (definition.prop_type !== value._tag) return Query.literal(false);

    const stored = Query.select({ id: Tables.props.recordId }).pipe(
      Query.from(Tables.props),
      Query.where(
        Query.andAll([
          Query.eq(Tables.props.recordId, Tables.records.id),
          Query.eq(Tables.props.propId, propId),
          Query.eq(Tables.props.value._tag.pipe(Json.text), value._tag),
          comparisons.stored,
        ]),
      ),
    );

    return Query.or(
      Query.exists(stored),
      Query.and(
        Query.not(propertyExistsPredicate(propId)),
        builtinFallbackPredicate(definition, value),
      ),
    );
  }

  // Missing or invalid definitions cannot satisfy an equality comparison.
  const definition = Query.select({ id: def.id }).pipe(
    Query.from(def),
    Query.where(
      Query.andAll([
        Query.eq(def.id, propId),
        Query.eq(def._tag, "prop"),
        Query.eq(def.attrs_valid, 1),
      ]),
    ),
  );

  const matching = definition.pipe(
    Query.leftJoin(
      Tables.props,
      Query.and(
        Query.eq(Tables.props.recordId, Tables.records.id),
        Query.eq(Tables.props.propId, propId),
      ),
    ),
    Query.where(
      Query.and(
        Query.eq(def.prop_type, value._tag),
        Query.or(
          // A null joined record ID means no assignment exists at any path.
          Query.and(Query.isNull(Tables.props.recordId), comparisons.fallback),
          // Null or wrongly tagged assignments block the default.
          Query.and(
            Query.eq(Tables.props.value._tag.pipe(Json.text), value._tag),
            comparisons.stored,
          ),
        ),
      ),
    ),
  );

  return Query.exists(matching);
}

function expressionPredicate(expression: Model.FilterExpr, metadata: Metadata): RecordPredicate {
  return Match.value(expression).pipe(
    Match.tag("and", ({ val }) => filterPredicate(val, metadata)),
    // A missing title can yield SQL NULL. It belongs in the complement too.
    Match.tag("not", ({ val }) => Query.isDistinctFrom(expressionPredicate(val, metadata), true)),
    Match.tag("or", ({ val }) => {
      return Array.reduce<Model.FilterExpr, RecordPredicate>(
        val,
        Query.literal(false),
        (predicate, child) => {
          return Query.or(predicate, expressionPredicate(child, metadata));
        },
      );
    }),
    Match.tag("cmp", ({ val }) => comparisonPredicate(val, metadata)),
    Match.exhaustive,
  );
}

function comparisonPredicate(comparison: Model.FilterCmp, metadata: Metadata): RecordPredicate {
  return Match.value(comparison).pipe(
    Match.when(["id", "=", Schema.is(Model.RecordId)], ([, , id]) => {
      return Query.eq(Tables.records.id, id);
    }),
    Match.when(["_tag", "=", Schema.is(Model.RecordTag)], ([, , tag]) => {
      return Query.eq(Tables.records._tag, tag);
    }),
    Match.when(["prop_type", "=", Schema.is(Model.PropType)], ([, , type]) => {
      return Query.eq(Tables.records.prop_type, type);
    }),
    Match.when(["owned_type", "=", "enum_option"], () => {
      return Query.eq(Tables.records.owned_type, "enum_option");
    }),
    Match.when(["owned_parent", "=", Schema.is(Model.RecordId)], ([, , id]) => {
      return Query.eq(Tables.records.owned_parent, id);
    }),
    Match.when(["title", "exists", Match.boolean], ([, , exists]) => {
      return exists ? Query.isNotNull(Tables.records.title) : Query.isNull(Tables.records.title);
    }),
    Match.when(["title", "=", Match.string], ([, , title]) => {
      return Query.eq(Tables.records.title, title);
    }),
    Match.when(["title", "contains", Match.string], ([, , text]) => {
      return containsPredicate(Tables.records.title, text);
    }),
    Match.when(["body", "contains", Match.string], ([, , text]) => {
      return containsPredicate(Tables.records.text, text);
    }),
    Match.when(["body", "hasNode", Schema.is(Model.NodePattern)], ([, , pattern]) => {
      return hasNodePredicate(pattern);
    }),
    Match.when([Schema.is(Model.LinkTarget), "exists", true], ([[, direction, id]]) => {
      return linkPredicate(direction, id);
    }),
    Match.when(
      [["prop", Schema.is(Model.RecordId)], "=", Schema.is(Model.PropValue)],
      ([[, id], , value]) => {
        return propertyPredicate(id, value);
      },
    ),
    Match.when(
      [["prop", Schema.is(Model.RecordId)], "exists", Match.boolean],
      ([[, id], , exists]) => {
        return Query.eq(propertyExistsPredicate(id), exists);
      },
    ),
    Match.when(
      [["prop", Schema.is(Model.RecordId)], "violation", Match.boolean],
      ([[, propId], , violation]) => {
        if (metadata.defs === undefined) return Query.literal(false);

        const def = Record.get(metadata.defs, propId);

        if (Option.isNone(def)) return Query.literal(false);

        return Query.eq(propertyViolationPredicate(propId, def.value), violation);
      },
    ),
    Match.when([["rule", Schema.is(Model.RecordId)], "violation", true], ([[, ruleId]]) => {
      return pipe(
        metadata.rules ?? [],
        Array.findFirst((rule) => rule.id === ruleId),
        Option.match({
          onNone: () => Query.literal(false),
          onSome: ruleViolationPredicate,
        }),
      );
    }),
    Match.when(["rules", "violation", true], () => {
      return pipe(
        metadata.rules ?? [],
        Array.map(ruleViolationPredicate),
        DBPredicates.orAllBalanced,
      );
    }),
    Match.when(["props", "violation", true], () => {
      return pipe(
        metadata.defs ?? {},
        Record.values,
        Array.map((def) => {
          const violation = propertyViolationPredicate(def.id, def);

          // Built-ins have no stored definition record to archive.
          if (Option.isSome(BuiltinAttrs.find(def.id))) return violation;

          // Metadata includes archived definitions, so check this definition's archive flag in SQL.
          const unarchived = Query.select({ id: Tables.records.id }).pipe(
            Query.from(Tables.records),
            Query.where(Query.eq(Tables.records.id, def.id)),
            Query.where(filterPredicate([Filters.aliases.unarchived.make()])),
          );

          return Query.and(Query.exists(unarchived), violation);
        }),
        DBPredicates.orAllBalanced,
      );
    }),
    Match.exhaustive,
  );
}

function ruleViolationPredicate(rule: RuleRecord.Rule): RecordPredicate {
  return Query.and(filterPredicate(rule.rule_targets), missingRequiredProps(rule));
}

function propertyViolationPredicate(propId: Model.RecordId, def: Model.PropDef): RecordPredicate {
  const recordsWithInvalidProp = Query.select({ id: saved.recordId }).pipe(
    Query.from(saved),
    Query.where(Query.eq(saved.propId, propId)),
    Query.where(savedValueIsInvalid(def)),
  );

  // IN lets SQLite start from the property index instead of checking assignments for every record.
  return Query.inSubquery(Tables.records.id, recordsWithInvalidProp);
}

function savedValueIsInvalid(def: Model.PropDef) {
  const wrongType = Query.isDistinctFrom(saved.value._tag.pipe(Json.text), def.prop_type);

  const targets = Match.value(def).pipe(
    Match.when({ prop_type: "link" }, (def) => Option.some(def.prop_targets ?? [])),
    Match.when({ prop_type: "enum" }, (def) => {
      return Option.some([Filters.enumOptions.make(def.id), Filters.aliases.unarchived.make()]);
    }),
    Match.when({ prop_type: Match.is("text", "number", "bool", "date") }, () => Option.none()),
    Match.exhaustive,
  );

  if (Option.isNone(targets)) return wrongType;

  const validTarget = Query.select({ id: Tables.records.id }).pipe(
    Query.from(Tables.records),
    Query.where(Query.eq(Tables.records.id, saved.value.val.pipe(Json.text))),
    Query.where(filterPredicate(targets.value)),
  );

  return Query.or(wrongType, Query.not(Query.exists(validTarget)));
}

function missingRequiredProps(rule: RuleRecord.Rule): RecordPredicate {
  const pathMatches = Match.value(rule.rule_storage).pipe(
    Match.tag("top", () => Tables.props.path.pipe(Json.pathExists(Json.index(0)), Query.not)),
    Match.tag("group", () => {
      return Query.and(
        Query.eq(Tables.props.path.pipe(Json.index(0), Json.text), rule.id),
        Tables.props.path.pipe(Json.pathExists(Json.index(1)), Query.not),
      );
    }),
    Match.exhaustive,
  );

  return pipe(
    rule.expects,
    Record.filter(Model.RuleExpectation.guards.required),
    Record.keys,
    Array.map((propId) => {
      return Query.select({ id: Tables.props.recordId }).pipe(
        Query.from(Tables.props),
        Query.where(
          Query.and(
            Query.eq(Tables.props.recordId, Tables.records.id),
            Query.eq(Tables.props.propId, propId),
            pathMatches,
          ),
        ),
        (plan) => Query.exists(plan),
        Query.not,
      );
    }),
    DBPredicates.orAllBalanced,
  );
}

function propertyExistsPredicate(propId: Model.RecordId): RecordPredicate {
  // Defaults do not count as assignments. Top-level and grouped rows both count.
  return Query.exists(
    Query.select({ id: Tables.props.recordId }).pipe(
      Query.from(Tables.props),
      Query.where(
        Query.and(
          Query.eq(Tables.props.recordId, Tables.records.id),
          Query.eq(Tables.props.propId, propId),
        ),
      ),
    ),
  );
}

function hasNodePredicate(pattern: typeof Model.NodePattern.Type): RecordPredicate {
  const attrs = Query.literal(JSON.stringify(pattern.attrs ?? {}));

  // Follow content only. A stream reference can itself contain a filter in its attrs.
  return Fragment.expression({
    dbType: Type.boolean(),
    schema: Schema.Boolean,
    nullability: "maybe",
  })`EXISTS (
    WITH RECURSIVE nodes(value) AS (
      SELECT value FROM json_each(${Tables.records.content}, '$.content')
      UNION ALL
      SELECT child.value FROM nodes JOIN json_each(nodes.value, '$.content') AS child
    )
    SELECT 1 FROM nodes
    WHERE json_extract(nodes.value, '$.type') = ${Query.literal(pattern.type)}
      AND NOT EXISTS (
        SELECT key, type, atom FROM json_each(${attrs})
        EXCEPT
        SELECT key, type, atom FROM json_each(nodes.value, '$.attrs')
      )
  )`;
}

function containsPredicate(
  column: typeof Tables.records.text | typeof Tables.records.title,
  text: string,
): RecordPredicate {
  const pattern = Query.literal(`%${text.replace(/[!%_]/g, "!$&")}%`);

  // effect-qb 0.24.1 Query.like has no ESCAPE argument.
  return Fragment.expression({
    dbType: Type.boolean(),
    schema: Schema.Boolean,
    nullability: "maybe",
  })`${column} LIKE ${pattern} ESCAPE '!'`;
}

function linkPredicate(direction: "->" | "<-", id: Model.RecordId): RecordPredicate {
  return Query.exists(
    Query.select({ id: Tables.backlinks.sourceId }).pipe(
      Query.from(Tables.backlinks),
      Query.where(
        Match.value(direction).pipe(
          Match.when("->", () => {
            return Query.and(
              Query.eq(Tables.backlinks.sourceId, Tables.records.id),
              Query.eq(Tables.backlinks.targetId, id),
            );
          }),
          Match.when("<-", () => {
            return Query.and(
              Query.eq(Tables.backlinks.targetId, Tables.records.id),
              Query.eq(Tables.backlinks.sourceId, id),
            );
          }),
          Match.exhaustive,
        ),
      ),
    ),
  );
}

function builtinFallbackPredicate(
  definition: Model.PropDef,
  value: Model.PropValue,
): RecordPredicate {
  if (definition.id === BuiltinAttrs.dateId && Model.PropValue.guards.date(value)) {
    return Query.eq(RecordDateExpr.createdDate, value.val);
  }

  return Query.literal(Equal.equals(definition.prop_default, value));
}

export * as RecordFilter from "./filter";
