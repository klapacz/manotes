import { randomUUID } from "node:crypto";
import * as Api from "@manotes/api";
import { McpRelay } from "@manotes/api/mcp/relay";
import type { Manotes } from "@manotes/client";
import * as Model from "@manotes/model";
import { Array, Data, Effect, Option, Predicate, Record, Schema } from "effect";

const expr = Model.makeTargetFilterExpr;

const archivedId = Model.RecordId.make("builtin:archived");

export type Mode = Data.TaggedEnum<{
  Setup: {};
  Lookup: { readonly target: McpRelay.Target };
}>;

export const Mode = Data.taggedEnum<Mode>();

export const run = Effect.fn("BotSetup.run")(function* (
  manotes: typeof Manotes.Service.Service,
  mode: Mode,
) {
  const records = yield* manotes.atomic({
    target: Predicate.isTagged(mode, "Lookup") ? mode.target : McpRelay.client,
    input: {
      filter: [
        expr.or({
          val: (["prop", "owned", "rule", "preset"] as const).map((tag) => {
            return expr.cmp({ val: ["_tag", "=", tag] });
          }),
        }),
        expr.or({
          val: ["Kind", "Bot", "Instructions", "Path", "Bots"].map((title) => {
            return expr.cmp({ val: ["title", "=", title] });
          }),
        }),
      ],
    },
    output: Schema.Array(Api.Record),
    run: (api, options) => api.list(options),
  });

  const creates: { title: string; init: Api.CreateInit }[] = [];

  function queue(title: string, init: Exclude<Api.CreateInit, typeof Api.CreateFileInit.Type>) {
    if (Predicate.isTagged(mode, "Lookup")) {
      if (McpRelay.Target.guards.main(mode.target)) {
        return Effect.fail(new Error("Run bots setup and merge the changes into main first."));
      }

      return Effect.fail(new Error("Run bots setup first."));
    }

    // Later definitions reference this ID before we send the batch.
    const id = Model.RecordId.make(randomUUID());
    creates.push({ title, init: { ...init, id } });

    return Effect.succeed(id);
  }

  const props = records.filter(Api.Record.guards.prop);
  const existingKind = yield* find(props, "Kind");

  const kind = yield* Option.match(existingKind, {
    onSome: (prop) => validateProp(prop, "enum"),
    onNone: () => queue("Kind", Api.CreatePropInit.make({ prop_type: "enum" })),
  });

  const options = records
    .filter(Api.Record.guards.owned)
    .filter((record) => record.owned_parent === kind);

  const kindOption = Api.CreateOwnedInit.make({ owned_type: "enum_option", owned_parent: kind });

  const existingBot = yield* find(options, "Bot");

  const bot = yield* Option.match(existingBot, {
    onSome: (option) => check(option, option.owned_type === "enum_option"),
    onNone: () => queue("Bot", kindOption),
  });

  const existingInstructions = yield* find(options, "Instructions");

  const instructions = yield* Option.match(existingInstructions, {
    onSome: (option) => check(option, option.owned_type === "enum_option"),
    onNone: () => queue("Instructions", kindOption),
  });

  const hasKind = (id: Model.RecordId) => {
    return expr.cmp({ val: [["prop", kind], "=", Model.PropValue.cases.enum.make({ val: id })] });
  };

  const targets = [expr.cmp({ val: ["title", "exists", true] }), hasKind(bot)];
  const existingLink = yield* find(props, "Bot");

  const botLink = yield* Option.match(existingLink, {
    onSome: (prop) => validateProp(prop, "link", targets),
    onNone: () => {
      return queue("Bot", Api.CreatePropInit.make({ prop_type: "link", prop_targets: targets }));
    },
  });

  const existingPath = yield* find(props, "Path");

  const path = yield* Option.match(existingPath, {
    onSome: (prop) => validateProp(prop, "text"),
    onNone: () => queue("Path", Api.CreatePropInit.make({ prop_type: "text" })),
  });

  const note = expr.cmp({ val: ["_tag", "=", "note"] });

  const active = expr.cmp({
    val: [["prop", archivedId], "=", Model.PropValue.cases.bool.make({ val: false })],
  });

  const ruleTargets = [active, note, hasKind(instructions)];

  const expects = {
    [botLink]: Model.RuleExpectation.cases.required.make({}),
    [path]: Model.RuleExpectation.cases.optional.make({}),
  };

  const existingRule = yield* find(records.filter(Api.Record.guards.rule), "Instructions");

  const rule = yield* Option.match(existingRule, {
    onSome: (rule) => {
      return check(
        rule,
        Predicate.isTagged(rule.rule_storage, "group") &&
          Record.isSubrecord(expects, rule.rule_expects) &&
          sameFilter(rule.rule_targets, ruleTargets),
      );
    },
    onNone: () => {
      return queue(
        "Instructions",
        Api.CreateRuleInit.make({
          rule_targets: ruleTargets,
          rule_storage: Model.RuleStorage.cases.group.make({}),
          rule_expects: expects,
        }),
      );
    },
  });

  const filter = [note, active, hasKind(bot)];
  const existingPreset = yield* find(records.filter(Api.Record.guards.preset), "Bots");

  yield* Option.match(existingPreset, {
    onSome: (preset) => check(preset, sameFilter(preset.preset_filter, filter)),
    onNone: () => queue("Bots", Api.CreatePresetInit.make({ preset_filter: filter })),
  });

  if (creates.length > 0) {
    yield* manotes.atomic({
      input: creates,
      output: Schema.Void,
      run: async (api, creates) => {
        for (const { init, title } of creates) {
          await api.createRecord(init, [{ kind: "body.append", markdown: `# ${title}` }]);
        }
      },
    });
  }

  return { kind, bot, instructions, botLink, path, rule };
});

export type Definitions = Effect.Success<ReturnType<typeof run>>;

function find<A extends Api.Record>(records: readonly A[], title: string) {
  const matches = records.filter((record) => record.title === title);

  if (matches.length > 1) return Effect.fail(new Error(`Duplicate ${title}`));

  return Effect.succeed(Array.head(matches));
}

function validateProp(
  prop: typeof Api.Record.cases.prop.Type,
  type: Model.PropType,
  targets: Model.TargetFilter | null = null,
) {
  return check(
    prop,
    prop.prop_type === type &&
      Api.ValueState.guards.Unset(prop.prop_default.state) &&
      sameFilter(prop.prop_targets, targets),
  );
}

function check(record: Api.Record, valid: boolean) {
  const archived = record.props.top.find((entry) => entry.propId === archivedId)?.value.state;

  if (
    !valid ||
    (archived && Api.ValueState.guards.Valid(archived) && archived.value.val === true)
  ) {
    return Effect.fail(new Error(`Invalid ${record.title}`));
  }

  return Effect.succeed(record.id);
}

function sameFilter(actual: Model.Filter | null, expected: Model.Filter | null) {
  if (!actual || !expected) return actual === expected;

  return (
    actual.length === expected.length && expected.every((term) => Array.contains(actual, term))
  );
}

export * as BotSetup from "./setup.ts";
