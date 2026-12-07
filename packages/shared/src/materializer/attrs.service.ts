import { Context, Effect, Layer, Option, Record, Result, Array, Predicate, pipe } from "effect";
import * as Y from "yjs";
import { AttrsSchema } from "../attrs.schema";
import { BuiltinAttrs } from "../builtin-attrs";
import { DB } from "../db.service";
import { RecordRepo } from "../record.repo";
import { RecordSchema } from "../record.schema";
import { RecordDoc } from "../record/doc";
import { PropRepo } from "../prop.repo";
import { RuleExpectRepo } from "../rule-expect.repo";
import { YSchema } from "../y-schema";

export type Projection = Effect.Success<ReturnType<typeof project>>;

export class Service extends Context.Service<Service>()("MaterializerAttrs.Service", {
  make: Effect.gen(function* () {
    const db = yield* DB.Service;
    const recordRepo = yield* RecordRepo.Service;
    const propRepo = yield* PropRepo.Service;
    const expectRepo = yield* RuleExpectRepo.Service;

    const applyProjection = Effect.fn("MaterializerAttrs.applyProjection")(function* (opts: {
      readonly recordId: RecordSchema.Id;
      readonly projection: Projection;
    }) {
      yield* recordRepo.updateAttrs({ id: opts.recordId, columns: opts.projection.columns });

      yield* propRepo.deleteForRecord({ recordId: opts.recordId });

      if (Array.isReadonlyArrayNonEmpty(opts.projection.props)) {
        yield* propRepo.insert({
          rows: Array.map(opts.projection.props, (prop) => ({ ...prop, recordId: opts.recordId })),
        });
      }

      yield* expectRepo.deleteForRule({ ruleId: opts.recordId });

      if (Array.isReadonlyArrayNonEmpty(opts.projection.expects)) {
        yield* expectRepo.insert({
          rows: Array.map(opts.projection.expects, (expect) => ({
            ...expect,
            ruleId: opts.recordId,
          })),
        });
      }
    }, db.transaction);

    const materialize = Effect.fn("MaterializerAttrs.materialize")(function* (opts: {
      readonly recordId: RecordSchema.Id;
      readonly yDoc: Y.Doc;
    }) {
      const projection = yield* project({ yDoc: opts.yDoc });

      yield* applyProjection({ recordId: opts.recordId, projection });
    });

    return { materialize, applyProjection };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(DB.Service.layer),
    Layer.provide(RecordRepo.Service.layer),
    Layer.provide(PropRepo.Service.layer),
    Layer.provide(RuleExpectRepo.Service.layer),
  );
}

export const project = Effect.fn("MaterializerAttrs.project")(function* (opts: {
  readonly yDoc: Y.Doc;
}) {
  const { attrs } = RecordDoc.fromDoc({ doc: opts.yDoc });
  const loose = yield* YSchema.exportLoose(attrs);
  const strict = yield* YSchema.exportStrict(attrs).pipe(Effect.result);

  const date = pipe(
    Record.get(loose.props ?? {}, BuiltinAttrs.dateId),
    Option.filter(AttrsSchema.PropVal.guards.date),
    Option.map((prop) => prop.val),
    Option.getOrNull,
  );

  const columns: RecordRepo.AttrsColumns = {
    _tag: loose._tag ?? "note",
    prop_type: loose.prop_type ?? null,
    prop_default: loose.prop_default ?? null,
    prop_targets: loose.prop_targets ?? null,
    owned_type: loose.owned_type ?? null,
    owned_parent: loose.owned_parent ?? null,
    rule_storage: loose.rule_storage ?? null,
    rule_targets: loose.rule_targets ?? null,
    preset_filter: loose.preset_filter ?? null,
    preset_default: loose.preset_default ?? false,
    attrs_valid: Result.isSuccess(strict),
  };

  return {
    date,
    columns,
    props: pipe(
      loose.props ?? {},
      Record.filter(Predicate.isNotUndefined),
      Record.collect((id, value) => {
        if (Predicate.isTagged(value, "group")) {
          // Each grouped assignment carries its owning rule's ID.
          return Record.collect(value.props, (propId, value) => ({
            path: [id],
            propId,
            value,
          }));
        }

        return [{ path: [], propId: id, value }];
      }),
      Array.flatten,
    ),
    expects: pipe(
      loose.rule_expects ?? {},
      Record.filter(Predicate.isNotUndefined),
      Record.collect((propId, value) => ({ propId, value })),
    ),
  };
});

export * as MaterializerAttrs from "./attrs.service";
