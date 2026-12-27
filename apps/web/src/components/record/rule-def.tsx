import { useAtom } from "../../lib/atom-solid";
import { AttrsSchema } from "@manotes/shared/attrs.schema";
import { Attrs } from "@manotes/shared/attrs.service";
import { BuiltinAttrs } from "@manotes/shared/builtin-attrs";
import { PropDef } from "@manotes/shared/prop-def.service";
import { RecordFormat } from "@manotes/shared/record/format";
import { Data, Effect, Match, Option, Record, Stream } from "effect";
import { AsyncResult } from "effect/reactivity";
import { For, Show } from "solid-js";
import type * as Y from "yjs";
import { bindBranchRt } from "../../lib";
import { MenuQuery } from "../../lib/menu-query";
import { QueryEngine } from "../../lib/query-engine";
import { RecordLink } from "../../lib/record/link-component";
import { PlusIcon, XIcon } from "../icons";
import { Button } from "../ui/button";
import { ButtonGroup } from "../ui/button-group";
import { DescriptionList } from "../ui/description-list";
import { Picker } from "../ui/picker";
import { Surface } from "../ui/surface";
import { Focus } from "./focus";
import { RecordLabel } from "./record-label";
import { RuleTargets } from "./rule-targets";

export type Snapshot = {
  readonly rule_storage: AttrsSchema.RuleStorage | undefined;
  readonly rule_targets: AttrsSchema.TargetFilter | undefined;
  readonly rule_expects:
    | Readonly<Record<AttrsSchema.RecordId, AttrsSchema.RuleExpectation | undefined>>
    | undefined;
};

type Change = Data.TaggedEnum<{
  Storage: { storage: AttrsSchema.RuleStorage };
  Set: { propId: AttrsSchema.RecordId; value: AttrsSchema.RuleExpectation };
  Remove: { propId: AttrsSchema.RecordId };
}>;

const Change = Data.taggedEnum<Change>();

const storageChoices = [
  AttrsSchema.RuleStorage.cases.top.make({}),
  AttrsSchema.RuleStorage.cases.group.make({}),
].map((storage) => ({
  value: storage._tag,
  label: RecordFormat.ruleStorageLabel(storage),
  storage,
}));

const expectationChoices = [
  AttrsSchema.RuleExpectation.cases.required.make({}),
  AttrsSchema.RuleExpectation.cases.optional.make({}),
].map((expectation) => ({
  value: expectation._tag,
  label: RecordFormat.ruleExpectationLabel(expectation),
  expectation,
}));

export function Root(props: { recordId: AttrsSchema.RecordId; doc: Y.Doc; attrs: Snapshot }) {
  const focus = Focus.useNode();
  const [mutation, edit] = useAtom(Edit);
  const expects = () => props.attrs.rule_expects ?? {};
  const change = (change: Change) => edit({ doc: props.doc, change });

  const query: QueryEngine.Query<
    Picker.Choice & { propId: AttrsSchema.RecordId },
    unknown,
    PropDef.Service
  > = (request) => {
    return Stream.unwrap(PropDef.Service.useSync((defs) => defs.listDefs().stream)).pipe(
      Stream.switchMap((defs) => {
        return MenuQuery.choices(() => {
          return defs
            .filter((def) => !Record.has(expects(), def.id))
            .map((def) => ({
              value: def.id,
              propId: def.id,
              label: def.title || "Untitled",
              group: BuiltinAttrs.isBuiltin(def.id) ? "builtin" : "properties",
            }));
        })(request);
      }),
    );
  };

  return (
    <div class="px-4 pb-4">
      <Surface.Root highlighted={focus.highlightWithin()}>
        <Surface.Header>RULE</Surface.Header>
        <DescriptionList.Root>
          <DescriptionList.Row>
            <DescriptionList.Term>Storage</DescriptionList.Term>
            <DescriptionList.Details>
              <Picker.Root label="Storage">
                <Picker.Trigger variant="ghost" size="xs" disabled={mutation().waiting}>
                  {storageChoices.find((choice) => choice.value === props.attrs.rule_storage?._tag)
                    ?.label ?? "Invalid"}
                </Picker.Trigger>
                <Picker.Content>
                  {(close) => (
                    <Picker.Query<(typeof storageChoices)[number]>
                      label="Storage"
                      query={MenuQuery.choices(() => storageChoices)}
                      selected={props.attrs.rule_storage?._tag}
                      disabled={mutation().waiting}
                      onSelect={(choice) => {
                        change(Change.Storage({ storage: choice.storage }));
                        close();
                      }}
                    />
                  )}
                </Picker.Content>
              </Picker.Root>
            </DescriptionList.Details>
          </DescriptionList.Row>
          <DescriptionList.Row>
            <DescriptionList.Term>Matches</DescriptionList.Term>
            <DescriptionList.Details class="flex flex-col items-start">
              <RuleTargets.Links ruleId={props.recordId} targets={props.attrs.rule_targets} />
            </DescriptionList.Details>
          </DescriptionList.Row>
          <DescriptionList.Row>
            <DescriptionList.Term>Expected</DescriptionList.Term>
            <DescriptionList.Details class="flex flex-col items-start gap-1.5">
              <Show when={Record.keys(expects()).length > 0}>
                <div class="flex max-w-full flex-col items-start gap-1.5 px-2">
                  <For each={Record.keys(expects())}>
                    {(propId) => (
                      <ButtonGroup.Root class="max-w-full" aria-label="Expected property">
                        <Show
                          when={Option.getOrUndefined(BuiltinAttrs.find(propId))}
                          fallback={
                            <Button
                              as={RecordLink}
                              id={propId}
                              variant="outline"
                              size="xs"
                              class="min-w-0 shrink"
                            >
                              <span class="truncate">
                                <RecordLabel.Root id={propId} />
                              </span>
                            </Button>
                          }
                        >
                          {(def) => (
                            <span class="inline-flex h-7 min-w-0 items-center rounded-md border border-border bg-bg px-2 text-sm shadow-xs">
                              <span class="truncate">{def().title}</span>
                            </span>
                          )}
                        </Show>
                        <Picker.Root label="Expectation">
                          <Picker.Trigger
                            variant="outline"
                            size="xs"
                            class="text-fg-subtle hover:text-fg"
                            disabled={mutation().waiting}
                          >
                            {expectationChoices.find(
                              (choice) => choice.value === expects()[propId]?._tag,
                            )?.label ?? "Invalid"}
                          </Picker.Trigger>
                          <Picker.Content>
                            {(close) => (
                              <Picker.Query<(typeof expectationChoices)[number]>
                                label="Expectation"
                                query={MenuQuery.choices(() => expectationChoices)}
                                selected={expects()[propId]?._tag}
                                disabled={mutation().waiting}
                                onSelect={(choice) => {
                                  change(Change.Set({ propId, value: choice.expectation }));
                                  close();
                                }}
                              />
                            )}
                          </Picker.Content>
                        </Picker.Root>
                        <Button
                          variant="outline"
                          size="icon-xs"
                          aria-label="Remove expected property"
                          disabled={mutation().waiting}
                          onClick={() => change(Change.Remove({ propId }))}
                        >
                          <XIcon />
                        </Button>
                      </ButtonGroup.Root>
                    )}
                  </For>
                </div>
              </Show>
              <Picker.Root label="Add expected property">
                <Picker.Trigger
                  variant="ghost"
                  size="xs"
                  class="text-fg-subtle hover:text-fg"
                  disabled={mutation().waiting}
                >
                  <PlusIcon />
                  Add
                </Picker.Trigger>
                <Picker.Content>
                  {(close) => (
                    <Picker.Query
                      label="Add expected property"
                      query={query}
                      disabled={mutation().waiting}
                      onSelect={(choice) => {
                        change(
                          Change.Set({
                            propId: choice.propId,
                            value: AttrsSchema.RuleExpectation.cases.required.make({}),
                          }),
                        );
                        close();
                      }}
                    />
                  )}
                </Picker.Content>
              </Picker.Root>
            </DescriptionList.Details>
          </DescriptionList.Row>
        </DescriptionList.Root>
        <Show when={AsyncResult.isFailure(mutation())}>
          <Surface.Error>Unable to update rule.</Surface.Error>
        </Show>
      </Surface.Root>
    </div>
  );
}

const Edit = bindBranchRt((rt) => {
  return rt.fn(
    Effect.fn("ComponentsRecordRuleDef.edit")(function* (opts: {
      readonly doc: Y.Doc;
      readonly change: Change;
    }) {
      const attrs = yield* Attrs.Service;

      yield* Match.value(opts.change).pipe(
        Match.tag("Storage", ({ storage }) => attrs.setRuleStorage({ doc: opts.doc, storage })),
        Match.tag("Set", ({ propId, value }) => {
          return attrs.setRuleExpectation({ doc: opts.doc, propId, value });
        }),
        Match.tag("Remove", ({ propId }) => attrs.clearRuleExpectation({ doc: opts.doc, propId })),
        Match.exhaustive,
      );
    }),
  );
});

export * as RuleDef from "./rule-def";
