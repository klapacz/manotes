import * as Model from "@manotes/model";
import { Attrs } from "@manotes/shared/attrs.service";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import { Effect, Predicate, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { createMemo, Show } from "solid-js";
import type * as Y from "yjs";
import { BranchRt, MatchTag } from "../../lib";
import { useAtom } from "../../lib/atom-solid";
import { FilterHeader } from "./filter-header";
import { StreamFilterLink } from "./stream-filter-link";

export function Link(props: { clientId: Model.RecordId; access: Model.TargetFilter | undefined }) {
  return (
    <>
      <StreamFilterLink
        filter={props.access}
        source={PaneSchema.Source.cases.client.make({ id: props.clientId })}
      />
      <p class="text-xs text-fg-subtle">Filters reads only. Writes still go to Review.</p>
    </>
  );
}

export function Header(props: {
  clientId: Model.RecordId;
  filter: Model.Filter;
  onDiscard: (filter: Model.Filter) => void;
}) {
  const state = FilterHeader.useRecord(() => props.clientId);
  const [mutation, save] = useAtom(Save);

  const client = createMemo(() => {
    if (!Predicate.isTagged(state, "Success")) return undefined;

    if (!Predicate.isTagged(state.value.attrs, "client")) return undefined;

    return state.value;
  });

  const savedFilter = () => client()?.attrs.client_access ?? [];

  // Compare schema fields without Solid store internals or cached object comparisons.
  const modified = () => {
    return (
      client() !== undefined && !Schema.toEquivalence(Model.Filter)(props.filter, savedFilter())
    );
  };

  return (
    <FilterHeader.Root modified={modified()}>
      <FilterHeader.Title id={props.clientId}>
        <Show when={modified()} fallback="You're viewing access for">
          You modified access for
        </Show>
      </FilterHeader.Title>
      <Show when={modified() && client()}>
        {(current) => (
          <FilterHeader.Actions
            disabled={mutation().waiting}
            onDiscard={() => props.onDiscard(savedFilter())}
            onSave={() => save({ doc: current().doc, access: props.filter })}
          />
        )}
      </Show>
      <MatchTag
        when={state}
        cases={{
          Loading: () => <span>Loading agent…</span>,
          Error: () => <span class="text-error-fg">Unable to load agent.</span>,
          Success: () => (
            <Show when={!client()}>
              <span class="text-error-fg">Agent unavailable.</span>
            </Show>
          ),
        }}
      />
      <Show when={AsyncResult.isFailure(mutation())}>
        <span class="text-error-fg">Unable to save access.</span>
      </Show>
    </FilterHeader.Root>
  );
}

const Save = BranchRt.bind((rt) => {
  return rt.fn(
    Effect.fn("ComponentsRecordClientAccess.save")(function* (opts: {
      readonly doc: Y.Doc;
      readonly access: Model.Filter;
    }) {
      const attrs = yield* Attrs.Service;

      const access = yield* Schema.decodeEffect(
        Model.Filter.pipe(Schema.decodeTo(Model.TargetFilter)),
      )(opts.access);

      yield* attrs.setClientAccess({ doc: opts.doc, access });
    }),
  );
});

export * as ClientAccess from "./client-access";
