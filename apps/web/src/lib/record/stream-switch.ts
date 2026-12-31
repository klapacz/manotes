import * as Model from "@manotes/model";
import type { PresetRecordRepo } from "@manotes/shared/preset-record.repo";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import { StreamSettings } from "@manotes/shared/record/stream-settings";
import { Array, Data, Match, Order, Schema } from "effect";
import { PaneCursor } from "./pane.cursor";

export type Choice = Data.TaggedEnum<{
  preset: {
    readonly value: string;
    readonly label: string;
    readonly filter: Model.Filter;
    readonly isDefault: boolean;
  };
  branches: {
    readonly value: string;
    readonly label: string;
  };
  system: {
    readonly value: string;
    readonly label: string;
    readonly settings: StreamSettings.Settings;
  };
}>;

export const Choice = Data.taggedEnum<Choice>();

export const branches = Choice.branches({ value: "system:branches", label: "Branches" });

export const managementStreams = [
  Choice.system({
    value: "system:documents",
    label: "Documents",
    settings: { ...StreamSettings.defaultDisplay, filter: StreamSettings.defaultFilter },
  }),
  Choice.system({
    value: "system:files",
    label: "Files",
    settings: StreamSettings.systemStreams.files,
  }),
  Choice.system({
    value: "system:properties",
    label: "Properties",
    settings: StreamSettings.systemStreams.properties,
  }),
  Choice.system({
    value: "system:rules",
    label: "Rules",
    settings: StreamSettings.systemStreams.rules,
  }),
  Choice.system({
    value: "system:presets",
    label: "Presets",
    settings: StreamSettings.systemStreams.presets,
  }),
  Choice.system({
    value: "system:clients",
    label: "Agents",
    settings: StreamSettings.systemStreams.clients,
  }),
] as const;

export function presetChoice(preset: PresetRecordRepo.Def) {
  return Choice.preset({
    value: `preset:${preset.id}`,
    label: preset.title || "Untitled",
    filter: preset.preset_filter,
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

const filterEq = Schema.toEquivalence(Model.Filter);

export function matchPreset(filter: Model.Filter, presets: readonly PresetRecordRepo.Def[]) {
  return presets.find((preset) => filterEq(filter, preset.preset_filter));
}

export function matchStream(
  filter: Model.Filter,
  presets: readonly PresetRecordRepo.Def[],
): Choice | undefined {
  const preset = matchPreset(filter, presets);

  if (preset) return presetChoice(preset);

  for (const stream of managementStreams) {
    if (filterEq(filter, stream.settings.filter)) return stream;
  }

  return undefined;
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

function matchesChoice(pane: PaneSchema.Pane, choice: Choice) {
  if (Choice.$is("branches")(choice)) return PaneSchema.Pane.guards.branches(pane);

  if (!PaneSchema.Pane.guards.stream(pane)) return false;

  const filter = Choice.$is("system")(choice) ? choice.settings.filter : choice.filter;

  return filterEq(pane.filter, filter);
}

function makePane(choice: Choice, pane?: PaneSchema.Pane) {
  const current = pane && PaneSchema.Pane.guards.stream(pane) ? pane : undefined;

  const target = Match.value(choice).pipe(
    Match.tagsExhaustive({
      branches: () => PaneSchema.make.branches({}),
      system: (stream) => {
        return PaneSchema.make.stream({
          filter: stream.settings.filter,
          sort: stream.settings.sort,
          view: current?.view ?? stream.settings.view,
        });
      },
      preset: (preset) => {
        return PaneSchema.make.stream({
          filter: preset.filter,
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
