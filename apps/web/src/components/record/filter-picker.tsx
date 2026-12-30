import * as Model from "@manotes/model";
import type { JSX } from "@solidjs/web";
/**
 * Only the public API was checked. The implementation has not been carefully reviewed.
 * AI agents must notify the user of this review gap before working on this file.
 * @module
 */
import type { RecordRepo } from "@manotes/shared/record.repo";
import { Filters } from "@manotes/shared/record/filters";
import { Array, Equal, Match, Option, Predicate, Result, Stream } from "effect";
import { For, Show, createMemo, createSignal, untrack } from "solid-js";
import { Ban, CircleCheck, CircleDashed, CircleX } from "@lucide/solid";
import { DateSuggestions } from "../../lib/date-suggestions";
import { MenuQuery } from "../../lib/menu-query";
import { QueryEngine } from "../../lib/query-engine";
import { createFilterLabels, resolveFilterLabels } from "../../lib/filters";
import type { RecordCache } from "../../lib/record-cache.service";
import { Picker } from "../ui/picker";
import { SelectedIcon, XIcon } from "../icons";
import { CommandItem, CommandList, CommandScroll } from "../ui/command";
import type { ButtonProps } from "../ui/button";
import { FilterActions } from "./filter-actions";
import { RecordQuery } from "./record-query";
import { PropQuery } from "./prop-query";

export type FilterMenu = { open: boolean; body?: boolean };

export function FilterLabel(props: { label: Filters.DisplayLabel }) {
  const text = createFilterLabels(() => [props.label]);

  return (
    <span class="min-w-0 truncate" title={text()[0]}>
      {text()[0]}
    </span>
  );
}

export function FilterPicker(props: {
  label: string;
  filters: Filters.Registry;
  edit?: FilterActions.Target;
  siblings?: readonly FilterActions.Target[];
  menu?: FilterMenu;
  onMenuChange?: (menu: FilterMenu) => void;
  onSelect: (expression: Model.FilterExpr) => void;
  onOpenRecord?: (id: Model.RecordId) => void;
  onClearAll?: () => void;
  onClose?: () => void;
  children: JSX.Element;
  class?: string;
  variant?: ButtonProps["variant"];
  size?: ButtonProps["size"];
  title?: string;
  triggerRef?: (button: HTMLButtonElement) => void;
  initiallyOpen?: boolean;
}) {
  const [open, setOpen] = createSignal(props.initiallyOpen ?? false);

  return (
    <Picker.Root
      label={props.label}
      open={props.menu?.open ?? open()}
      onOpenChange={(open) => {
        setOpen(open);
        props.onMenuChange?.({ open });
      }}
    >
      <Picker.Trigger
        ref={props.triggerRef}
        class={props.class}
        variant={props.variant}
        size={props.size}
        title={props.title}
      >
        {props.children}
      </Picker.Trigger>
      <Picker.Content
        onCloseAutoFocus={
          props.onClose
            ? (event) => {
                event.preventDefault();
                props.onClose?.();
              }
            : undefined
        }
      >
        {(close) => (
          <FilterCommands
            filters={props.filters}
            edit={props.edit}
            siblings={props.siblings}
            body={props.menu?.body}
            onSelect={(expression) => {
              props.onSelect(expression);
              close();
            }}
            onOpenRecord={
              props.onOpenRecord ? (id) => close(() => props.onOpenRecord?.(id)) : undefined
            }
            onClearAll={props.onClearAll}
            close={(action) => {
              if (!props.onClose) return close(action);
              close(() => {
                action();
                props.onClose?.();
              });
            }}
          />
        )}
      </Picker.Content>
    </Picker.Root>
  );
}

function FilterCommands(props: {
  filters: Filters.Registry;
  edit?: FilterActions.Target;
  siblings?: readonly FilterActions.Target[];
  body?: boolean;
  close: (action: () => void) => void;
  onSelect: (expression: Model.FilterExpr) => void;
  onOpenRecord?: (id: Model.RecordId) => void;
  onClearAll?: () => void;
}) {
  const [exclude, setExclude] = createSignal(false);

  const select = (expression: Model.FilterExpr) => {
    props.onSelect(exclude() ? Filters.negate(expression) : expression);
  };

  const editing = () => props.edit && Filters.splitNegation(props.edit.expression).expression;

  // Seed the initial subpage on mount only; FilterCommands unmounts after the
  // close animation, so deriving from props would blink back to the main page
  // while closing.
  const [group, setGroup] = createSignal(
    untrack(() => {
      if (props.edit) return Option.getOrUndefined(props.filters.findGroup(props.edit.expression));

      if (props.body) return Option.getOrUndefined(props.filters.findGroup(Filters.body.make("")));

      return undefined;
    }),
  );

  const [groupSearch, setGroupSearch] = createSignal<string>();
  const labels = createFilterLabels(() => props.filters.groups.map((group) => group.label));

  const current = createMemo(() => FilterActions.grouped(props.filters, props.siblings ?? []));

  const query = createMemo(() => {
    const groups = props.filters.groups;
    const names = labels();

    const actions: readonly MenuQuery.Action[] = [
      ...groups.map((group, index) => {
        const details = Array.filterMap(current().get(group) ?? [], (target) => {
          return Result.fromOption(props.filters.getLabel(target.expression), () => undefined);
        });

        return {
          value: String(index),
          label: names[index] ?? Filters.renderLabel(group.label),
          suffix: <Picker.Caret />,
          detail: details.length
            ? () => (
                <FilterLabel
                  label={Filters.Label.Parts({
                    val: Array.flatMap(details, (label, i) => {
                      return i ? [Filters.Label.Literal({ val: ", " }), label] : [label];
                    }),
                  })}
                />
              )
            : undefined,
          run: (search?: string) => {
            setGroupSearch(search);
            setGroup(group);
          },
        };
      }),
      {
        value: "and",
        label: "AND group",
        run: () => select(Model.makeFilterExpr.and({ val: [] })),
      },
      {
        value: "or",
        label: "OR group",
        run: () => select(Model.makeFilterExpr.or({ val: [] })),
      },
    ];

    return QueryEngine.combine([
      MenuQuery.actions(() => actions),
      ...(props.onOpenRecord
        ? [
            MenuQuery.nested({
              label: "Open record",
              query: QueryEngine.map(RecordQuery.query, (record): MenuQuery.Action => ({
                ...record,
                run: () => props.onOpenRecord?.(record.value),
              })),
            }),
          ]
        : []),
      ...groups.map((group, groupIndex) => {
        return MenuQuery.nested({
          label: names[groupIndex] ?? Filters.renderLabel(group.label),
          query: QueryEngine.map(
            QueryEngine.combine(
              group.entries.map((entry, index) => entryQuery(entry, index, editing())),
            ),
            (choice): MenuQuery.Action => ({
              ...choice,
              value: `${groupIndex}:${choice.value}`,
              group: undefined,
              groupLabel: undefined,
              run: () => select(choice.expression),
            }),
          ),
        });
      }),
    ]);
  });

  const active = createMemo(() => {
    if (exclude()) return [];

    if (props.edit) return [props.edit];
    const selected = group();

    return selected ? (current().get(selected) ?? []) : [];
  });

  const currentValue = () => {
    if (props.edit) return editing();

    // Adding a positive condition keeps exclusions on the same field.
    return active().length === 1 ? active()[0]?.expression : undefined;
  };

  const actions = () => (
    <For each={active()}>
      {(target, index) => (
        <TargetActions
          target={target}
          index={index()}
          filters={props.filters}
          close={props.close}
        />
      )}
    </For>
  );

  const list = (items: JSX.Element, back?: () => void) => (
    <CommandList>
      <CommandScroll>
        <Show when={active().length > 1}>
          {actions()}
          <div role="separator" class="my-1 border-t border-border-subtle" />
        </Show>
        {items}
      </CommandScroll>
      <Picker.Footer>
        <Show when={active().length === 1}>{actions()}</Show>
        <Show when={!props.edit && active().length !== 1}>
          <CommandItem value="negate-next" onSelect={() => setExclude((value) => !value)}>
            <Ban />
            {exclude() ? "Cancel negation" : "Negate next filter"}
            <Show when={exclude()}>
              <SelectedIcon aria-label="NOT active" />
            </Show>
          </CommandItem>
        </Show>
        <Show when={!back && props.onClearAll}>
          {(clear) => (
            <CommandItem value="clear-all" onSelect={() => props.close(clear())}>
              <XIcon /> Clear all filters
            </CommandItem>
          )}
        </Show>
        <Show when={back}>{(goBack) => <Picker.Back onSelect={goBack()} />}</Show>
      </Picker.Footer>
    </CommandList>
  );

  return (
    <Show
      when={group()}
      fallback={
        <Picker.Query label="Search filters" query={query()} onSelect={(action) => action.run()}>
          {(items) => list(items)}
        </Picker.Query>
      }
    >
      {(group) => (
        <GroupCommands
          group={group()}
          search={groupSearch()}
          value={currentValue()}
          onSelect={select}
          list={list}
          onBack={() => setGroup(undefined)}
        />
      )}
    </Show>
  );
}

function TargetActions(props: {
  target: FilterActions.Target;
  index: number;
  filters: Filters.Registry;
  close: (action: () => void) => void;
}) {
  const row = () => Filters.splitNegation(props.target.expression);
  const label = () => Option.getOrUndefined(props.filters.getLabel(props.target.expression));

  return (
    <>
      <CommandItem
        value={`negate:${props.index}`}
        onSelect={() => props.close(props.target.negate)}
      >
        <Ban />
        {row().negated ? "Remove negation" : "Negate"}
        <Show when={Option.getOrUndefined(props.filters.getLabel(row().expression))}>
          {(name) => <FilterLabel label={name()} />}
        </Show>
      </CommandItem>
      <CommandItem value={`clear:${props.index}`} onSelect={() => props.close(props.target.clear)}>
        <XIcon />
        Clear
        <Show when={label()}>{(name) => <FilterLabel label={name()} />}</Show>
      </CommandItem>
    </>
  );
}

type Choice = Picker.Choice & { expression: Model.FilterExpr };

type Candidate = Picker.Choice & { raw: Filters.PickerValue };

function GroupCommands(props: {
  group: Filters.Group;
  search?: string;
  value?: Model.FilterExpr;
  onSelect: (expression: Model.FilterExpr) => void;
  onBack: () => void;
  list: (items: JSX.Element, back: () => void) => JSX.Element;
}) {
  const labels = createFilterLabels(() => {
    return [
      props.group.label,
      ...props.group.entries.map((entry) => entry.picker?.label ?? props.group.label),
    ];
  });

  const [parameter, setParameter] = createSignal<{ entry: Filters.Named; search: string }>();

  const current = () => {
    return props.value
      ? Array.findFirst(props.group.entries, (entry) => {
          return Option.isSome(entry.selection(props.value!));
        })
      : Option.none();
  };

  const initialSearch = () => {
    return Option.match(current(), {
      onNone: () => undefined,
      onSome: (entry) => {
        const value = Option.getOrUndefined(entry.selection(props.value!));

        return entry.picker &&
          ["Text", "Number", "Date"].includes(entry.picker._tag) &&
          value !== undefined
          ? String(value)
          : undefined;
      },
    });
  };

  const query = createMemo(() => {
    const queries: QueryEngine.Query<
      Choice | MenuQuery.Action,
      unknown,
      RecordRepo.Service | RecordCache.Service
    >[] = props.group.entries.map((entry, index) => {
      if (Predicate.isTagged(entry, "Named") && entry.picker && props.group.entries.length > 1) {
        const label = labels()[index + 1] ?? Filters.renderLabel(entry.picker.label);

        return (request) => {
          return Stream.succeed([
            {
              score: 1,
              value: {
                value: `parameter:${index}`,
                label,
                suffix: <Picker.Caret />,
                run: () => setParameter({ entry, search: request.text }),
              },
            },
          ]);
        };
      }

      return entryQuery(entry, index, props.value);
    });

    return (request: QueryEngine.Request) => {
      return Stream.zipLatestAll(
        ...queries.map((query, index) => {
          return query(
            props.group.entries[index]?.picker?._tag === "Choices" ? { text: "" } : request,
          );
        }),
      ).pipe(Stream.map(Array.flatten));
    };
  });

  return (
    <Show
      when={parameter()}
      fallback={
        <Picker.Query
          label={labels()[0] ?? "Filter values"}
          initialSearch={props.search ?? initialSearch()}
          query={query()}
          onSelect={(choice) => {
            if ("run" in choice) choice.run();
            else props.onSelect(choice.expression);
          }}
        >
          {(items) => props.list(items, props.onBack)}
        </Picker.Query>
      }
    >
      {(parameter) => (
        <GroupCommands
          group={{ label: parameter().entry.picker!.label, entries: [parameter().entry] }}
          value={
            props.value && Option.isSome(parameter().entry.selection(props.value))
              ? props.value
              : undefined
          }
          search={parameter().search}
          onSelect={props.onSelect}
          onBack={() => setParameter(undefined)}
          list={props.list}
        />
      )}
    </Show>
  );
}

function entryQuery(
  entry: Filters.Definition,
  index: number,
  expression?: Model.FilterExpr,
): QueryEngine.Query<Choice, unknown, RecordRepo.Service | RecordCache.Service> {
  const selection = expression ? entry.selection(expression) : Option.none();

  if (!entry.picker) return namedEntryQuery(entry, index, selection);

  const candidates = pickerCandidates(entry.picker, index, selection);

  return (request) => {
    return candidates(request).pipe(
      Stream.map((matches) => {
        return Array.filterMap(matches, (match) => {
          return Result.fromOption(
            Option.map(entry.select(match.value.raw), (selected) => ({
              ...match,
              value: { ...match.value, expression: selected },
            })),
            () => undefined,
          );
        });
      }),
    );
  };
}

function namedEntryQuery(
  entry: Filters.Definition,
  index: number,
  selection: Option.Option<Filters.PickerValue>,
): QueryEngine.Query<Choice, unknown, RecordCache.Service> {
  const item = Option.flatMap(entry.select(undefined), (expression) => {
    return Option.map(entry.getLabel(expression), (label) => ({ expression, label }));
  });

  if (Option.isNone(item)) return MenuQuery.choices(() => []);
  const { expression: target, label } = item.value;

  const toChoice = (text: string): Choice => ({
    value: String(index),
    label: text,
    expression: target,
    suffix: Option.isSome(selection) ? (
      <SelectedIcon aria-label="Selected" class="size-4" />
    ) : undefined,
  });

  if (!Array.isReadonlyArrayNonEmpty(Filters.labelRecords(label))) {
    return MenuQuery.choices(() => [toChoice(Filters.renderLabel(label))]);
  }

  return (request) => {
    return resolveFilterLabels([label]).pipe(
      Stream.switchMap(([resolved]) => {
        return MenuQuery.choices(() => [toChoice(resolved ?? Filters.renderLabel(label))])(request);
      }),
    );
  };
}

function pickerCandidates(
  picker: NonNullable<Filters.Definition["picker"]>,
  index: number,
  selection: Option.Option<Filters.PickerValue>,
): QueryEngine.Query<Candidate, unknown, RecordRepo.Service> {
  const makeCandidate = (value: Filters.PickerValue, label: string): Candidate => ({
    value: `${index}:${JSON.stringify(value)}`,
    label,
    raw: value,
    detail:
      picker.defaultValue !== undefined && Equal.equals(picker.defaultValue, value)
        ? () => "Default"
        : undefined,
    suffix: Option.contains(selection, value) ? (
      <SelectedIcon aria-label="Selected" class="size-4" />
    ) : undefined,
  });

  return Match.value(picker).pipe(
    Match.tag("Choices", ({ groups }) => {
      return MenuQuery.choices(() => {
        return groups.flatMap((group) => {
          return group.choices.map((item) => ({
            ...makeCandidate(item.value, item.label),
            icon: choiceIcon(item.icon),
            group: group.label ? `${index}:${group.label}` : "operators",
            groupLabel: group.label ? () => group.label : undefined,
          }));
        });
      });
    }),
    Match.tag("Record", ({ filter }) => {
      const query = filter.length ? RecordQuery.scoped({ filter }) : RecordQuery.query;

      return QueryEngine.map(query, (record) => ({
        ...makeCandidate(record.value, record.label),
        badge: record.badge,
        group: String(index),
        groupLabel: () => <FilterLabel label={picker.label} />,
      }));
    }),
    Match.tag("Text", () => {
      return (request: QueryEngine.Request) => {
        return Stream.succeed([
          ...(request.text === "" &&
          Predicate.isString(picker.defaultValue) &&
          picker.defaultValue !== ""
            ? [{ score: 1, value: makeCandidate(picker.defaultValue, picker.defaultValue) }]
            : []),
          {
            // Free-text accepts any query, so keep it below concrete matches in combined pickers.
            score: 0.2,
            value: makeCandidate(
              request.text,
              request.text === "" ? 'Use empty text ""' : request.text,
            ),
          },
        ]);
      };
    }),
    Match.tag("Number", () => {
      return (request: QueryEngine.Request) => {
        return Stream.succeed(
          !request.text.trim() && Predicate.isNumber(picker.defaultValue)
            ? [{ score: 1, value: makeCandidate(picker.defaultValue, String(picker.defaultValue)) }]
            : Option.match(PropQuery.parseNumber(request.text), {
                onNone: () => [],
                onSome: ({ val }) => [{ score: 1, value: makeCandidate(val, String(val)) }],
              }),
        );
      };
    }),
    Match.tag("Date", () => {
      const fallback = Predicate.isString(picker.defaultValue) ? picker.defaultValue : undefined;

      return QueryEngine.map(DateSuggestions.withDefault(fallback), (date) => {
        return makeCandidate(date.id, date.title);
      });
    }),
    Match.exhaustive,
  );
}

function choiceIcon(icon: Filters.ChoiceIcon | undefined): JSX.Element | undefined {
  if (!icon) return undefined;

  return Match.value(icon).pipe(
    Match.when("set", () => <CircleCheck aria-hidden="true" />),
    Match.when("valid", () => <CircleCheck aria-hidden="true" />),
    Match.when("unset", () => <CircleDashed aria-hidden="true" />),
    Match.when("invalid", () => <CircleX aria-hidden="true" />),
    Match.exhaustive,
  );
}
