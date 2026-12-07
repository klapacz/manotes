import { Array, Option, Schema, pipe } from "effect";
import { ExpressionAst, Fragment, Json, Query, Scalar, Table, Type } from "effect-qb";
import { AttrsSchema } from "../attrs.schema";
import { BuiltinAttrs } from "../builtin-attrs";
import { Tables } from "../db.tables";
import type { RecordSchema } from "../record.schema";
import { TemporalSchema } from "../temporal.schema";

// Explicit Scalar + ExpressionAst annotations keep emitted declarations nameable
// while preserving effect-qb's non-nullable ExpressionOutput inference.
export type RecordDateScalar<Ast extends ExpressionAst.Any = ExpressionAst.CustomSqlNode> =
  Scalar.Scalar<string, ReturnType<typeof Type.text>, "never", "standard", "scalar", "records"> & {
    readonly [ExpressionAst.TypeId]: Ast;
  };

export type EffectiveDateScalar = RecordDateScalar<
  ExpressionAst.VariadicNode<"coalesce", readonly [Scalar.Any, RecordDateScalar]>
>;

const dateProp = Table.alias(Tables.props, "date_prop");

// Primary key is (recordId, path, propId); matching path = '[]' hits the PK directly.
const topLevelDateProp = Query.select({
  val: dateProp.value.val.pipe(Json.text),
}).pipe(
  Query.from(dateProp),
  Query.where(
    Query.andAll([
      Query.eq(dateProp.recordId, Tables.records.id),
      Fragment.expression({
        dbType: Type.boolean(),
        schema: Schema.Boolean,
        nullability: "never",
      })`${dateProp.path} = ${Query.literal("[]")}`,
      Query.eq(dateProp.propId, BuiltinAttrs.dateId),
      Query.eq(dateProp.value._tag.pipe(Json.text), "date"),
    ]),
  ),
);

export const createdDate: RecordDateScalar = Fragment.expression({
  dbType: Type.text(),
  schema: TemporalSchema.PlainDateString,
  nullability: "never",
})`date(${Tables.records.createdAt}, 'localtime')`;

export const effectiveDate: EffectiveDateScalar = Query.coalesce(
  Query.scalar(topLevelDateProp),
  createdDate,
);

export function resolveEffectiveDate(
  props: ReadonlyArray<{
    readonly path: readonly RecordSchema.Id[];
    readonly propId: RecordSchema.Id;
    readonly value: AttrsSchema.PropVal;
  }>,
  fallbackDate: string,
): string {
  return pipe(
    props,
    Array.findFirst((prop) => prop.path.length === 0 && prop.propId === BuiltinAttrs.dateId),
    Option.map((prop) => prop.value),
    Option.filter(AttrsSchema.PropVal.guards.date),
    Option.map((value) => value.val),
    Option.getOrElse(() => fallbackDate),
  );
}

export * as RecordDateExpr from "./date-expr.internal";
