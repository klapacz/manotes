import { Dynamic } from "@solidjs/web";
import * as Icons from "../icons";
import { ExecuteApi } from "@manotes/shared/execute-api";
import { Materializer } from "@manotes/shared/materializer.service";
import { usePresets } from "../../lib/filters";
import { StreamSwitcher } from "./stream-switcher";
import type * as Model from "@manotes/model";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import type { ComponentProps, JSX } from "@solidjs/web";
import { Equal, Effect, Stream, Match, Predicate } from "effect";
import { type Accessor, createMemo, getOwner, For, Loading, Show } from "solid-js";
import { GraphRt, RecordStreamCache } from "../../lib";
import { RecordLink } from "../../lib/record/link-component";
import { PaneNavigate } from "../../lib/record/pane.navigate";
import { StreamSwitch } from "../../lib/record/stream-switch";
import type { Renderer } from "../../lib/record/codeview-ui";
import { CodeviewRt } from "../../lib/record/codeview-rt";
import { Link } from "@tanstack/solid-router";
import { createStreamRefLabel } from "../../lib/editor/stream-ref/extension";
import { cva } from "../../lib/cva";
import { DescriptionList } from "../ui/description-list";
import { Surface } from "../ui/surface";
import Editor from "../../editor";
import { Button } from "../ui/button";
import { Picker } from "../ui/picker";
import { MenuQuery } from "../../lib/menu-query";
import { RecordLabel } from "./record-label";
import { Focus } from "./focus";
import { PaneEmptyState, PaneHeader, PaneShell, RecordShell } from "./shared";

export function useView(preset: Accessor<StreamSwitch.Stream | undefined>) {
  // Keep the session across filter changes, but never share closures between presets.
  return createMemo(
    () => {
      const choice = preset();

      if (choice?._tag !== "preset" || !choice.script) return;

      return { id: choice.id, script: choice.script };
    },
    { equals: Equal.equals },
  );
}

export function Root(
  props: Pick<ComponentProps<"section">, "ref"> & {
    view: { id: Model.RecordId; script: string };
    preset: StreamSwitch.Stream | undefined;
  },
) {
  const fid = Focus.useId();
  const node = Focus.createNode(() => ({ id: fid.pane(), focus: Focus.focusBrowseTarget }));
  const presets = usePresets();

  const owner = getOwner();

  const result = GraphRt.useStream(() => {
    const source = props.view.script;

    return Stream.unwrap(
      Effect.gen(function* () {
        const cache = yield* RecordStreamCache.Service;
        // The worker advances the main checkpoint. Only materialize individual records on writes.
        const reads = yield* ExecuteApi.makeMainApi();
        const writes = yield* ExecuteApi.makeApi().pipe(Effect.provide(Materializer.Service.layer));

        return CodeviewRt.stream({
          source,
          api: {
            list: reads.list,
            createRecord: writes.createRecord,
            editRecord: writes.editRecord,
          },
          owner,
          useRows: (filter) => GraphRt.useStream(() => cache.viewRecords(filter)),
          build,
        });
      }),
    );
  });

  return (
    <Focus.NodeProvider node={node}>
      <Focus.Element as={PaneShell} ref={props.ref}>
        <PaneHeader>
          <StreamSwitcher presets={presets()} matched={props.preset} />
        </PaneHeader>
        <Loading fallback={null}>
          <div class="min-h-0 flex-1 overflow-auto px-6 pt-3 pb-6 @max-[29rem]/pane:px-3">
            <Show
              when={result().content}
              fallback={<PaneEmptyState>{result().error}</PaneEmptyState>}
            >
              {(content) => <Nodes items={content()()} />}
            </Show>
          </div>
        </Loading>
      </Focus.Element>
    </Focus.NodeProvider>
  );
}

// Host constructors bind native components immediately. Mount them under the
// pane's Solid owner so editors, menus and links inherit the right contexts.
type Child = { mount: () => JSX.Element; icon?: boolean };

function Nodes(props: { items: readonly Child[] }) {
  return <For each={props.items}>{(child) => child.mount()}</For>;
}

const build: Renderer<Child> = (value, click, region) => {
  if (Predicate.isTagged(value, "region")) {
    const read = region(value.id);

    return { mount: () => <Nodes items={read()} /> };
  }

  return {
    icon: Predicate.isTagged(value, "icon"),
    mount: () => {
      return Match.value(value).pipe(
        Match.tagsExhaustive({
          text: (value) => (
            <span class="min-w-0 truncate" title={value.text}>
              {value.text}
            </span>
          ),
          link: (value) => {
            const target = value.target;
            const style = linkStyle({ variant: value.variant });

            return Predicate.isTagged(target, "record") ? (
              <RecordLink id={target.id} class={style}>
                <RecordLabel.Root id={target.id} symbol={target.symbol} />
              </RecordLink>
            ) : (
              <StreamLink target={target} class={style} />
            );
          },
          editor: (value) => <InlineEditor id={value.id} />,
          icon: (value) => (
            <Dynamic
              component={Icons[value.name]}
              class="inline-block size-4 align-middle"
              aria-hidden="true"
            />
          ),
          picker: (value) => (
            <Picker.Root label={value.label}>
              <Picker.Trigger size="xs" class="max-w-full">
                <span class="truncate">
                  {value.options.find((option) => option.value === value.value)?.label ??
                    value.label}
                </span>
                <Icons.ChevronsUpDownIcon />
              </Picker.Trigger>
              <Picker.Content>
                {(close) => (
                  <Picker.Query<(typeof value.options)[number]>
                    label={value.label}
                    query={MenuQuery.choices(() => value.options)}
                    selected={value.value}
                    onSelect={(option) => {
                      close();
                      click(option.action);
                    }}
                  />
                )}
              </Picker.Content>
            </Picker.Root>
          ),
          button: (value) => (
            <Button
              variant={value.variant ?? "ghost"}
              size={value.content.length === 1 && value.content[0]?.icon ? "icon-xs" : "xs"}
              aria-label={value.ariaLabel}
              onClick={() => click(value.action)}
            >
              <Nodes items={value.content} />
            </Button>
          ),
          stack: (value) => (
            <div class={stackStyle({ gap: value.gap })}>
              <Nodes items={value.content} />
            </div>
          ),
          surface: (value) => (
            <Surface.Root>
              <Show when={value.header.length}>
                <Surface.Header>
                  <Nodes items={value.header} />
                </Surface.Header>
              </Show>
              <Nodes items={value.content} />
            </Surface.Root>
          ),
          fields: (value) => (
            <DescriptionList.Root>
              <For each={value.entries}>
                {(entry) => (
                  <DescriptionList.Row class="items-center">
                    <DescriptionList.Term class="truncate" title={entry.term}>
                      {entry.term}
                    </DescriptionList.Term>
                    <DescriptionList.Details class="truncate px-2 @sm/description-list:px-0">
                      <Nodes items={entry.details} />
                    </DescriptionList.Details>
                  </DescriptionList.Row>
                )}
              </For>
            </DescriptionList.Root>
          ),
          table: (value) => (
            <table class="w-full text-left text-sm">
              <Nodes items={value.content} />
            </table>
          ),
          thead: (value) => (
            <thead class="sticky top-0 bg-bg text-fg-subtle">
              <Nodes items={value.content} />
            </thead>
          ),
          tbody: (value) => (
            <tbody>
              <Nodes items={value.content} />
            </tbody>
          ),
          tr: (value) => (
            <tr>
              <Nodes items={value.content} />
            </tr>
          ),
          th: (value) => {
            const scope = value.variant === "muted" ? "rowgroup" : "col";

            return (
              <th
                scope={scope}
                colspan={value.colSpan}
                class={cellStyle({ kind: scope, align: value.align, variant: value.variant })}
              >
                <Nodes items={value.content} />
              </th>
            );
          },
          td: (value) => (
            <td
              colspan={value.colSpan}
              class={cellStyle({ kind: "body", align: value.align, variant: value.variant })}
            >
              <Nodes items={value.content} />
            </td>
          ),
        }),
      );
    },
  };
};

const stackStyle = cva({
  base: "flex min-w-0 flex-col",
  variants: {
    gap: { sm: "gap-2", md: "gap-4", lg: "gap-6" },
  },
  defaultVariants: { gap: "md" },
});

const linkStyle = cva({
  base: "min-w-0 truncate hover:underline",
  variants: {
    variant: {
      muted: "text-fg-subtle",
      emphasized: "text-fg",
      primary: "text-primary-fg",
    },
  },
});

const cellStyle = cva({
  // Let the first column take the remaining width without its text sizing the table.
  base: "truncate first:w-full first:max-w-0 not-first:max-w-[min(30cqi,16rem)]",
  variants: {
    align: { left: "text-left", center: "text-center", right: "text-right" },
    variant: { muted: "text-fg-subtle" },
    kind: {
      col: "py-3 pr-4 font-medium",
      rowgroup: "bg-bg-subtle p-2 font-medium [&>*+*]:ml-2",
      body: "border-t border-hairline py-3 pr-4 align-middle last:pr-2",
    },
  },
  defaultVariants: { align: "left" },
});

function StreamLink(props: { target: PaneSchema.StreamSettings; class: string }) {
  const nextLink = PaneNavigate.useNextLink();
  const label = createStreamRefLabel(() => props.target);

  return (
    <Link {...nextLink(PaneSchema.make.stream(props.target))} class={props.class} title={label()}>
      {label()}
    </Link>
  );
}

function InlineEditor(props: { id: Model.RecordId }) {
  const node = Focus.createRecordNode(
    () => props.id,
    () => ({ focus: Focus.focusBrowseTarget }),
  );

  return (
    <Focus.NodeProvider node={node}>
      <Focus.Element>
        <RecordShell>
          <Editor recordId={props.id} />
        </RecordShell>
      </Focus.Element>
    </Focus.NodeProvider>
  );
}

export * as Codeview from "./codeview";
