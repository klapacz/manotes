import { Array, Context, Effect, flow, Layer, Option, Record, Result, Stream } from "effect";
import { EffectDB } from "./effect-db";
import { RecordSchema } from "./record.schema";
import { RuleExpect } from "./rule-expect";
import { RuleExpectRepo } from "./rule-expect.repo";
import { RuleRecordRepo } from "./rule-record.repo";

export type Rule = RuleRecordRepo.Rule & {
  readonly expects: ReturnType<typeof RuleExpect.reduceExpects>;
};

export class Service extends Context.Service<Service>()("RuleRecord.Service", {
  make: Effect.gen(function* () {
    const records = yield* RuleRecordRepo.Service;
    const expectations = yield* RuleExpectRepo.Service;

    const list = flow(records.list, EffectDB.mapResult(toRules));

    const reactiveRules = () => {
      const rules = records.listRules().stream;
      const expects = expectations.findAll().stream;

      return Stream.zipLatestWith(rules, expects, (rules, expects) => {
        const byRule = Array.groupBy(expects, (expect) => expect.ruleId);

        // Index repository rows once; the rest of the pipeline keeps rule IDs as keys.
        return Record.fromEntries(
          Array.map(rules, (rule) => {
            return [
              rule.id,
              { ...rule, expects: expectsForRule({ ruleId: rule.id, byRule }) },
            ] as const;
          }),
        );
      }).pipe(Stream.withSpan("RuleRecord.reactiveRules"));
    };

    return { list, reactiveRules };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide([RuleRecordRepo.Service.layer, RuleExpectRepo.Service.layer]),
  );
}

const toRules = Array.map(
  ({ expectations, ...rule }: RuleRecordRepo.RuleWithExpectations): Rule => ({
    ...rule,
    expects: RuleExpect.reduceExpects(expectations),
  }),
);

function expectsForRule(opts: {
  readonly ruleId: RecordSchema.Id;
  readonly byRule: Readonly<Record<RecordSchema.Id, readonly RuleExpectRepo.Record[]>>;
}) {
  const rows = Record.get(opts.byRule, opts.ruleId).pipe(Option.getOrElse(() => []));

  return RuleExpect.reduceExpects(
    Array.filterMap(rows, (row) => {
      return Option.fromNullishOr(row.value).pipe(
        Option.map((expectation): RuleExpect.Expect => ({
          propId: row.propId,
          ruleId: row.ruleId,
          expectation,
        })),
        Result.fromOption(() => undefined),
      );
    }),
  );
}

export * as RuleRecord from "./rule-record.service";
