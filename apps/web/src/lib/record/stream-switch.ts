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
    readonly id: PaneSchema.SystemId;
    readonly value: string;
    readonly label: string;
    readonly filter: Model.Filter;
    readonly sort: PaneSchema.StreamSort;
    readonly view: PaneSchema.StreamView;
  };
}>;

export const Choice = Data.taggedEnum<Choice>();

export const branches = Choice.branches({ value: "system:branches", label: "Branches" });

function systemChoice(id: PaneSchema.SystemId, label: string, settings: StreamSettings.Settings) {
  return Choice.system({ id, value: `system:${id}`, label, ...settings });
}

export const managementStreams = [
  systemChoice(PaneSchema.systemId.documents, "Documents", {
    ...StreamSettings.defaultDisplay,
    filter: StreamSettings.defaultFilter,
  }),
  systemChoice(PaneSchema.systemId.files, "Files", StreamSettings.systemStreams.files),
  systemChoice(
    PaneSchema.systemId.properties,
    "Properties",
    StreamSettings.systemStreams.properties,
  ),
  systemChoice(PaneSchema.systemId.rules, "Rules", StreamSettings.systemStreams.rules),
  systemChoice(PaneSchema.systemId.presets, "Presets", StreamSettings.systemStreams.presets),
  systemChoice(PaneSchema.systemId.clients, "Agents", StreamSettings.systemStreams.clients),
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
  pane: PaneSchema.PaneStream,
  presets: readonly PresetRecordRepo.Def[],
): Stream | undefined {
  return Match.value(pane).pipe(
    Match.tagsExhaustive({
      stream: () => undefined,
      system: (system) => managementStreams.find((item) => item.id === system.id),
      preset: (preset) => {
        const record = presets.find((item) => item.id === preset.id);

        return record && presetChoice(record);
      },
    }),
  );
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

  const streams = input.stack.filter(PaneSchema.isStream);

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

  return pane._tag === choice._tag && pane.id === choice.id;
}

function makePane(choice: Choice, pane?: PaneSchema.Pane) {
  const current = pane && PaneSchema.isStream(pane) ? pane : undefined;

  const target = Match.value(choice).pipe(
    Match.tagsExhaustive({
      branches: () => PaneSchema.make.branches({}),
      system: (stream) => {
        return PaneSchema.make.system({
          id: stream.id,
          filter: [],
          sort: stream.sort,
          view: current?.view ?? stream.view,
        });
      },
      preset: (preset) => {
        return PaneSchema.make.preset({
          id: preset.id,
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
