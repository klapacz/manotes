import * as Model from "@manotes/model";
import { Attrs } from "@manotes/shared/attrs.service";
import { Filters } from "@manotes/shared/record/filters";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import { StreamSettings } from "@manotes/shared/record/stream-settings";
import { Effect, Predicate, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { createMemo, Show } from "solid-js";
import type * as Y from "yjs";
import { BranchRt, MatchTag } from "../../lib";
import { useAtom } from "../../lib/atom-solid";
import { PaneNavigate } from "../../lib/record/pane.navigate";
import { Button } from "../ui/button";
import { FilterHeader } from "./filter-header";
import { StreamFilterLink } from "./stream-filter-link";

export function Links(props: { ruleId: Model.RecordId; targets: Model.TargetFilter | undefined }) {
  const openNext = PaneNavigate.useOpenNext();

  const openInvalid = () => {
    openNext(
      PaneSchema.make.stream({
        ...StreamSettings.defaultDisplay,
        filter: [Filters.ruleViolation.make(props.ruleId)],
      }),
    );
  };

  return (
    <>
      <StreamFilterLink
        filter={props.targets}
        source={PaneSchema.Source.cases.rule.make({ id: props.ruleId })}
      />
      <Button variant="ghost" size="xs" class="text-fg-subtle hover:text-fg" onClick={openInvalid}>
        Show violations
      </Button>
    </>
  );
}

export function Header(props: {
  ruleId: Model.RecordId;
  filter: Model.Filter;
  onDiscard: (filter: Model.Filter) => void;
}) {
  const state = FilterHeader.useRecord(() => props.ruleId);
  const [mutation, save] = useAtom(Save);

  const rule = createMemo(() => {
    if (!Predicate.isTagged(state, "Success")) return undefined;

    if (!Predicate.isTagged(state.value.attrs, "rule")) return undefined;

    return state.value;
  });

  const savedFilter = () => rule()?.attrs.rule_targets ?? [];

  // Compare schema fields without Solid store internals or cached object comparisons.
  const modified = () => {
    return rule() !== undefined && !Schema.toEquivalence(Model.Filter)(props.filter, savedFilter());
  };

  return (
    <FilterHeader.Root modified={modified()}>
      <FilterHeader.Title id={props.ruleId}>
        <Show when={modified()} fallback="You're viewing matches for">
          You modified matches for
        </Show>
      </FilterHeader.Title>
      <Show when={modified() && rule()}>
        {(current) => (
          <FilterHeader.Actions
            disabled={mutation().waiting}
            onDiscard={() => props.onDiscard(savedFilter())}
            onSave={() => save({ doc: current().doc, targets: props.filter })}
          />
        )}
      </Show>
      <MatchTag
        when={state}
        cases={{
          Loading: () => <span>Loading rule…</span>,
          Error: () => <span class="text-error-fg">Unable to load rule.</span>,
          Success: () => (
            <Show when={!rule()}>
              <span class="text-error-fg">Rule unavailable.</span>
            </Show>
          ),
        }}
      />
      <Show when={AsyncResult.isFailure(mutation())}>
        <span class="text-error-fg">Unable to save matches.</span>
      </Show>
    </FilterHeader.Root>
  );
}

const Save = BranchRt.bind((rt) => {
  return rt.fn(
    Effect.fn("ComponentsRecordRuleTargets.save")(function* (opts: {
      readonly doc: Y.Doc;
      readonly targets: Model.Filter;
    }) {
      const attrs = yield* Attrs.Service;

      const targets = yield* Schema.decodeEffect(
        Model.Filter.pipe(Schema.decodeTo(Model.TargetFilter)),
      )(opts.targets);

      yield* attrs.setRuleTargets({ doc: opts.doc, targets });
    }),
  );
});

export * as RuleTargets from "./rule-targets";
