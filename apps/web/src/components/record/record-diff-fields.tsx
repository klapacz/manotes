import type { JSX } from "@solidjs/web";
import type { AttrsSchema } from "@manotes/shared/attrs.schema";
import type {
  FieldChange,
  FieldLabel,
  FieldValue,
  SnapshotField,
} from "@manotes/shared/record/diff";
import { RecordFormat } from "@manotes/shared/record/format";
import { StreamSettings } from "@manotes/shared/record/stream-settings";
import { Errored, For, Show } from "solid-js";
import { MatchTag } from "../../lib";
import { cx } from "../../lib/cva";
import { createStreamRefLabel } from "../../lib/editor/stream-ref/extension";
import { DescriptionList } from "../ui/description-list";
import { Surface } from "../ui/surface";
import { PropPicker } from "./prop-picker";
import { RecordLabel } from "./record-label";

export function RecordFields(props: {
  fields: readonly SnapshotField[];
  header?: JSX.Element;
  highlighted?: boolean;
}): JSX.Element {
  return (
    <FieldsSurface
      hasRows={props.fields.length > 0}
      added
      header={props.header}
      fallbackTitle="Fields"
      highlighted={props.highlighted}
    >
      <For each={props.fields}>
        {(field) => (
          <DescriptionList.Row>
            <DescriptionList.Term>
              <FieldLabelView label={field.label} />
            </DescriptionList.Term>
            <DescriptionList.Details class="px-2 py-1 text-fg">
              <FieldValueView value={field.value} />
            </DescriptionList.Details>
          </DescriptionList.Row>
        )}
      </For>
    </FieldsSurface>
  );
}

export function RecordFieldChanges(props: {
  changes: readonly FieldChange[];
  header?: JSX.Element;
  highlighted?: boolean;
}): JSX.Element {
  return (
    <FieldsSurface
      hasRows={props.changes.length > 0}
      header={props.header}
      fallbackTitle="Changed fields"
      highlighted={props.highlighted}
    >
      <For each={props.changes}>{(change) => <DiffRowLayout change={change} />}</For>
    </FieldsSurface>
  );
}

function FieldsSurface(props: {
  hasRows: boolean;
  added?: boolean;
  header?: JSX.Element;
  fallbackTitle: string;
  highlighted?: boolean;
  children: JSX.Element;
}): JSX.Element {
  return (
    <Show when={props.hasRows || props.header !== undefined}>
      <div class="px-4 pb-2">
        <Surface.Root
          highlighted={props.highlighted}
          class={cx(
            props.added && "bg-success-control data-[highlighted=true]:bg-success-control-hover",
          )}
        >
          <Surface.Header class={props.hasRows ? undefined : "pb-0"}>
            {props.header ?? props.fallbackTitle}
          </Surface.Header>
          <Show when={props.hasRows}>
            <DescriptionList.Root>{props.children}</DescriptionList.Root>
          </Show>
        </Surface.Root>
      </div>
    </Show>
  );
}

function FieldLabelView(props: { label: FieldLabel }): JSX.Element {
  return (
    <MatchTag
      when={props.label}
      cases={{
        text: (label) => label().text,
        prop: (label) => (
          <span class="flex items-center gap-1">
            <Show when={label().path[0]}>
              {(ruleId) => (
                <>
                  <RecordLabel.Root id={ruleId()} />
                  <span>/</span>
                </>
              )}
            </Show>
            <RecordLabel.Root id={label().propId} />
          </span>
        ),
        ruleExpect: (label) => (
          <span class="flex items-center gap-1">
            <span>Expects</span>
            <RecordLabel.Root id={label().propId} />
          </span>
        ),
      }}
    />
  );
}

function FieldValueView(props: { value: FieldValue }): JSX.Element {
  return (
    <MatchTag
      when={props.value}
      cases={{
        text: (val) => val().text,
        date: (val) => RecordFormat.formatShortDate(val().date),
        propVal: (val) => <PropPicker.ValueLabel value={val().value} />,
        filter: (val) => <FilterLabel filter={val().filter} />,
        record: (val) => <RecordLabel.Root id={val().id} />,
      }}
    />
  );
}

function DiffRowLayout(props: { change: FieldChange }): JSX.Element {
  return (
    <DescriptionList.Row>
      <DescriptionList.Term>
        <FieldLabelView label={props.change.label} />
      </DescriptionList.Term>
      <DescriptionList.Details class="flex flex-wrap items-center gap-1.5 px-2 py-1">
        <Show when={props.change.before}>
          {(before) => (
            <span class="inline-flex max-w-full truncate rounded-sm bg-error-control px-1.5 py-0.5 text-error-fg-subtle line-through">
              <FieldValueView value={before()} />
            </span>
          )}
        </Show>
        <Show when={props.change.before !== null && props.change.after !== null}>
          <span class="text-fg-subtle">→</span>
        </Show>
        <Show when={props.change.after}>
          {(after) => (
            <span class="inline-flex max-w-full truncate rounded-sm bg-success-control px-1.5 py-0.5 text-success-fg">
              <FieldValueView value={after()} />
            </span>
          )}
        </Show>
      </DescriptionList.Details>
    </DescriptionList.Row>
  );
}

function FilterLabel(props: { filter: AttrsSchema.Filter }): JSX.Element {
  const label = createStreamRefLabel(() => ({
    ...StreamSettings.defaultDisplay,
    filter: props.filter,
  }));

  return <Errored fallback="Filter">{label()}</Errored>;
}
