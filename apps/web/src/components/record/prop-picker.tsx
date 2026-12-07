import type { JSX } from "@solidjs/web";
import { RecordFormat } from "@manotes/shared/record/format";
import { AttrsSchema } from "@manotes/shared/attrs.schema";
import { Attrs } from "@manotes/shared/attrs.service";
import { createWritableMemo } from "@solid-primitives/memo";
import { Match, Option } from "effect";
import { Match as Case, Show, Switch } from "solid-js";
import { PropQuery } from "./prop-query";
import { Command, CommandItem, CommandList } from "../ui/command";
import { UseDefaultIcon, ArrowUpRightIcon } from "../icons";
import { Picker } from "../ui/picker";
import { DateCommand } from "./date-command";
import { RecordLabel } from "./record-label";
import { MatchTag } from "../../lib";

type ValueProps = {
  propId: AttrsSchema.RecordId;
  label: string;
  type: PropQuery.EditableType;
  targets: AttrsSchema.TargetFilter | undefined;
  defaultValue: Option.Option<AttrsSchema.PropVal>;
  state: Attrs.ValueState<AttrsSchema.PropVal>;
  search?: string;
  disabled?: boolean;
  onChange: (value: AttrsSchema.PropVal) => void;
  onOpenRecord: (id: AttrsSchema.RecordId) => void;
  children: (items: JSX.Element) => JSX.Element;
};

export function Value(props: ValueProps) {
  return (
    <Switch>
      <Case when={props.type === "bool"}>
        <Picker.Query
          label={props.label}
          query={PropQuery.values({
            propId: props.propId,
            type: "bool",
            targets: undefined,
            defaultValue: props.defaultValue,
          })}
          initialSearch={props.search}
          selected={Match.value(props.state).pipe(
            Match.tag("Valid", ({ value }) => RecordFormat.propValueLabel(value)),
            Match.orElse(() => undefined),
          )}
          disabled={props.disabled}
          onSelect={(choice) => props.onChange(choice.propVal)}
        >
          {props.children}
        </Picker.Query>
      </Case>
      <Case when={props.type === "number"}>
        <NumberInput {...props} />
      </Case>
      <Case when={props.type === "text"}>
        <TextInput {...props} />
      </Case>
      <Case when={props.type === "date"}>
        <DateValueInput {...props} />
      </Case>
      <Case when={props.type === "link" || props.type === "enum"}>
        <RecordInput {...props} />
      </Case>
    </Switch>
  );
}

function RecordInput(props: ValueProps) {
  const selected = () => {
    return Match.value(props.state).pipe(
      Match.when(
        { _tag: Match.is("Valid", "Invalid"), value: { _tag: Match.is("link", "enum") } },
        ({ value }) => value.val,
      ),
      Match.orElse(() => undefined),
    );
  };

  const defaultValue = () => {
    return props.defaultValue.pipe(
      Option.filter(
        (value) => AttrsSchema.PropVal.guards.link(value) || AttrsSchema.PropVal.guards.enum(value),
      ),
      Option.getOrUndefined,
    );
  };

  return (
    <Picker.Query
      label={props.label}
      query={PropQuery.values({
        propId: props.propId,
        type: props.type,
        targets: props.targets,
        defaultValue: props.defaultValue,
      })}
      initialSearch={props.search}
      selected={selected()}
      disabled={props.disabled}
      onSelect={(choice) => props.onChange(choice.propVal)}
    >
      {(items) => {
        return props.children(
          <>
            {items}
            <Show when={defaultValue()}>
              {(value) => (
                <UseDefault value={value()} disabled={props.disabled} onSelect={props.onChange} />
              )}
            </Show>
            <Show when={selected()}>
              {(id) => (
                <CommandItem value="open-record" onSelect={() => props.onOpenRecord(id())}>
                  <ArrowUpRightIcon />
                  Open record
                  <span class="ml-auto min-w-0 max-w-[50%] text-fg-subtle">
                    <RecordLabel.Root id={id()} />
                  </span>
                </CommandItem>
              )}
            </Show>
          </>,
        );
      }}
    </Picker.Query>
  );
}

function NumberInput(props: ValueProps) {
  const [text, setText] = createWritableMemo(() => {
    return (
      props.search ??
      Match.value(props.state).pipe(
        Match.when({ _tag: "Valid", value: AttrsSchema.PropVal.guards.number }, ({ value }) => {
          return value.val.toString();
        }),
        Match.orElse(() => ""),
      )
    );
  });

  const value = () => PropQuery.parseNumber(text());

  const defaultValue = () => {
    return props.defaultValue.pipe(
      Option.filter(AttrsSchema.PropVal.guards.number),
      Option.getOrUndefined,
    );
  };

  return (
    <Command filter={false} query={text()} onQueryChange={setText}>
      <Picker.Input
        aria-label={props.label}
        placeholder="Enter a number…"
        disabled={props.disabled}
      />
      {props.children(
        <>
          <Picker.Apply
            disabled={props.disabled || Option.isNone(value())}
            onSelect={() => {
              return value().pipe(Option.match({ onNone: () => {}, onSome: props.onChange }));
            }}
          />
          <Show when={defaultValue()}>
            {(value) => (
              <UseDefault value={value()} disabled={props.disabled} onSelect={props.onChange} />
            )}
          </Show>
        </>,
      )}
    </Command>
  );
}

function TextInput(props: ValueProps) {
  const [text, setText] = createWritableMemo(() => {
    return (
      props.search ??
      Match.value(props.state).pipe(
        Match.when(
          { _tag: "Valid", value: AttrsSchema.PropVal.guards.text },
          ({ value }) => value.val,
        ),
        Match.orElse(() => ""),
      )
    );
  });

  const defaultValue = () => {
    return props.defaultValue.pipe(
      Option.filter(AttrsSchema.PropVal.guards.text),
      Option.getOrUndefined,
    );
  };

  return (
    <Command filter={false} query={text()} onQueryChange={setText}>
      <Picker.Input aria-label={props.label} placeholder="Enter text…" disabled={props.disabled} />
      {props.children(
        <>
          <Picker.Apply
            disabled={props.disabled}
            onSelect={() => props.onChange(AttrsSchema.PropVal.cases.text.make({ val: text() }))}
          />
          <Show when={defaultValue()}>
            {(value) => (
              <UseDefault value={value()} disabled={props.disabled} onSelect={props.onChange} />
            )}
          </Show>
        </>,
      )}
    </Command>
  );
}

function DateValueInput(props: ValueProps) {
  const selected = () => {
    return Match.value(props.state).pipe(
      Match.when({ _tag: "Valid", value: AttrsSchema.PropVal.guards.date }, ({ value }) => {
        return value.val;
      }),
      Match.orElse(() => undefined),
    );
  };

  return (
    <div style={DateCommand.listStyle}>
      <Picker.Query
        label={props.label}
        placeholder='Try "next Friday" or a date…'
        query={PropQuery.values({
          propId: props.propId,
          type: "date",
          targets: undefined,
          defaultValue: props.defaultValue,
        })}
        initialSearch={props.search}
        selected={selected()}
        disabled={props.disabled}
        onSelect={(choice) => props.onChange(choice.propVal)}
      >
        {(items) => {
          return props.children(
            <DateCommand.Editor
              value={selected()}
              disabled={props.disabled}
              onChange={(val) => props.onChange(AttrsSchema.PropVal.cases.date.make({ val }))}
              suggestions={items}
            />,
          );
        }}
      </Picker.Query>
    </div>
  );
}

function UseDefault(props: {
  value: AttrsSchema.PropVal;
  disabled: boolean | undefined;
  onSelect: (value: AttrsSchema.PropVal) => void;
}) {
  return (
    <CommandItem
      value="use-default"
      disabled={props.disabled}
      onSelect={() => props.onSelect(props.value)}
    >
      <UseDefaultIcon />
      <span class="flex-1">Use Default</span>
      <span class="min-w-0 truncate text-sm text-fg-subtle">
        <ValueLabel value={props.value} />
      </span>
    </CommandItem>
  );
}

export function Invalid(props: { state: Attrs.ValueState<AttrsSchema.PropVal> }) {
  return (
    <Show when={Attrs.ValueState.$is("Invalid")(props.state)}>
      <p class="px-3 py-2 text-sm text-error-fg">
        <StateLabel state={props.state} />
      </p>
    </Show>
  );
}

export function ValueLabel(props: { value: AttrsSchema.PropVal }) {
  return (
    <MatchTag
      when={props.value}
      cases={{
        link: (value) => <RecordLabel.Root id={value().val} />,
        enum: (value) => <RecordLabel.Root id={value().val} />,
        date: (value) => (
          <time datetime={value().val}>{RecordFormat.formatShortDate(value().val)}</time>
        ),
        text: (value) => RecordFormat.propValueLabel(value()),
        number: (value) => RecordFormat.propValueLabel(value()),
        bool: (value) => RecordFormat.propValueLabel(value()),
      }}
    />
  );
}

export function StateLabel(props: { state: Attrs.ValueState<AttrsSchema.PropVal> }) {
  return (
    <MatchTag
      when={props.state}
      cases={{
        Unset: () => "Choose",
        Valid: (state) => <ValueLabel value={state().value} />,
        Invalid: (state) => (
          <>
            Invalid
            <Show when={state().value}>
              {(value) => (
                <>
                  : <ValueLabel value={value()} />
                </>
              )}
            </Show>
          </>
        ),
      }}
    />
  );
}

export function Unavailable(props: { children: JSX.Element }) {
  return (
    <Command filter={false}>
      <CommandList>
        <p class="px-3 py-2 text-sm text-fg-subtle">Property is unavailable.</p>
        {props.children}
      </CommandList>
    </Command>
  );
}

export function BuiltinBadge(props: { builtin: boolean }) {
  return (
    <Show when={props.builtin}>
      <span class="shrink-0 text-sm text-fg-subtle">builtin</span>
    </Show>
  );
}

export * as PropPicker from "./prop-picker";
