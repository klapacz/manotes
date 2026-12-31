import type * as Model from "@manotes/model";
import type { PresetRecordRepo } from "@manotes/shared/preset-record.repo";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import { StreamSettings } from "@manotes/shared/record/stream-settings";
import { Array, Data, Match, Order } from "effect";
import { PaneCursor } from "./pane.cursor";

export type Choice = Data.TaggedEnum<{
  preset: {
    readonly id: Model.RecordId;
    readonly value: string;
    readonly label: string;
    readonly filter: Model.Filter;
    readonly script?: string;
    readonly isDefault: boolean;
  };
  branches: {
    readonly value: string;
    readonly label: string;
  };
  system: {
    readonly id: typeof PaneSchema.SystemId.Type;
    readonly value: string;
    readonly label: string;
    readonly filter: Model.Filter;
    readonly sort: PaneSchema.StreamSort;
    readonly view: PaneSchema.StreamView;
  };
}>;

export const Choice = Data.taggedEnum<Choice>();

export const branches = Choice.branches({ value: "system:branches", label: "Branches" });

export const managementStreams = [
  Choice.system({
    id: "documents",
    value: "system:documents",
    label: "Documents",
    ...StreamSettings.defaultDisplay,
    filter: StreamSettings.defaultFilter,
  }),
  Choice.system({
    id: "files",
    value: "system:files",
    label: "Files",
    ...StreamSettings.systemStreams.files,
  }),
  Choice.system({
    id: "properties",
    value: "system:properties",
    label: "Properties",
    ...StreamSettings.systemStreams.properties,
  }),
  Choice.system({
    id: "rules",
    value: "system:rules",
    label: "Rules",
    ...StreamSettings.systemStreams.rules,
  }),
  Choice.system({
    id: "presets",
    value: "system:presets",
    label: "Presets",
    ...StreamSettings.systemStreams.presets,
  }),
  Choice.system({
    id: "clients",
    value: "system:clients",
    label: "Agents",
    ...StreamSettings.systemStreams.clients,
  }),
] as const;

export function presetChoice(preset: PresetRecordRepo.Def) {
  return Choice.preset({
    id: preset.id,
    value: `preset:${preset.id}`,
    label: preset.title || "Untitled",
    filter: preset.preset_filter,
    script: preset.preset_view,
    isDefault: preset.preset_default,
  });
}

const byDefaultAndTitle = Order.combine(
  Order.mapInput(
    Order.flip(Order.Boolean),
    (preset: ReturnType<typeof presetChoice>) => preset.isDefault,
  ),
  Order.mapInput(Order.String, (preset: ReturnType<typeof presetChoice>) => preset.label),
);

export function presetChoices(presets: readonly PresetRecordRepo.Def[]) {
  return Array.sort(presets.map(presetChoice), byDefaultAndTitle);
}

export type Stream = Exclude<Choice, { _tag: "branches" }>;

export function choiceFor(
  stream: PaneSchema.Stream,
  presets: readonly PresetRecordRepo.Def[],
): Stream | undefined {
  return PaneSchema.Stream.match(stream, {
    stream: () => undefined,
    system: (system) => managementStreams.find((item) => item.id === system.id),
    preset: (preset) => {
      const record = presets.find((item) => item.id === preset.id);

      return record && presetChoice(record);
    },
  });
}

export function filter(paneFilter: Model.Filter, preset: Stream | undefined): Model.Filter {
  return preset ? [...preset.filter, ...paneFilter] : paneFilter;
}

export function switchStream(
  pane: PaneSchema.Pane,
  choice: Choice,
  next: boolean,
): PaneCursor.Transform {
  if (next) return PaneCursor.openNext(makePane(choice));

  return PaneCursor.updateCurrent(() => makePane(choice, pane));
}

export function resolveLastStream(input: {
  stack: PaneCursor.Stack | undefined;
  focusedPaneId: PaneSchema.Id | undefined;
  previousStreamId: PaneSchema.Id | undefined;
}) {
  if (!input.stack) return;

  const streams = input.stack.filter(PaneSchema.Pane.guards.stream);

  return (
    streams.find((pane) => pane.paneId === input.focusedPaneId) ??
    streams.find((pane) => pane.paneId === input.previousStreamId) ??
    streams.at(0)
  );
}

export function sidebarPane(input: {
  firstPane: PaneSchema.Pane | undefined;
  lastStream: PaneSchema.PaneStream | undefined;
  choice: Choice;
}) {
  // Reuse a matching pane so it keeps its scroll position and display settings.
  if (input.firstPane && matchesChoice(input.firstPane, input.choice)) return input.firstPane;

  if (input.lastStream && matchesChoice(input.lastStream, input.choice)) return input.lastStream;

  // Keeping the stream's pane ID lets the stream switcher fade between views.
  return makePane(input.choice, input.lastStream);
}

export function matchesChoice(pane: PaneSchema.Pane, choice: Choice) {
  if (Choice.$is("branches")(choice)) return PaneSchema.Pane.guards.branches(pane);

  if (!PaneSchema.Pane.guards.stream(pane)) return false;

  return pane.stream._tag === choice._tag && pane.stream.id === choice.id;
}

function makePane(choice: Choice, pane?: PaneSchema.Pane) {
  const current = pane && PaneSchema.Pane.guards.stream(pane) ? pane : undefined;

  const target = Match.value(choice).pipe(
    Match.tagsExhaustive({
      branches: () => PaneSchema.make.branches({}),
      system: (stream) => {
        return PaneSchema.make.stream({
          stream: PaneSchema.Stream.cases.system.make({ id: stream.id }),
          filter: [],
          sort: stream.sort,
          view: current?.view ?? stream.view,
        });
      },
      preset: (preset) => {
        return PaneSchema.make.stream({
          stream: PaneSchema.Stream.cases.preset.make({ id: preset.id }),
          filter: [],
          sort: current?.sort ?? StreamSettings.defaultDisplay.sort,
          view: current?.view ?? StreamSettings.defaultDisplay.view,
        });
      },
    }),
  );

  if (!pane) return target;

  return { ...target, paneId: pane.paneId };
}

export * as StreamSwitch from "./stream-switch";
