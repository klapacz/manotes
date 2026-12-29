import * as Model from "@manotes/model";
import type { PresetRecordRepo } from "@manotes/shared/preset-record.repo";
import { Filters } from "@manotes/shared/record/filters";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import { StreamSettings } from "@manotes/shared/record/stream-settings";
import { Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { StreamSwitch } from "./stream-switch";

const decodePane = Schema.decodeUnknownSync(PaneSchema.Pane);

const decodeStreamPane = Schema.decodeUnknownSync(PaneSchema.Pane.cases.stream);

const cmp = Model.makeFilterExpr.cmp;

const notesFilter: Model.Filter = [
  cmp({ val: ["_tag", "=", "note"] }),
  Filters.aliases.unarchived.make(),
];

const notesPreset: PresetRecordRepo.Def = {
  id: Model.RecordId.make("preset-notes"),
  title: "Notes",
  preset_filter: notesFilter,
  preset_default: true,
};

const untitledPreset: PresetRecordRepo.Def = {
  id: Model.RecordId.make("preset-untitled"),
  title: null,
  preset_filter: [cmp({ val: ["title", "exists", true] })],
  preset_default: false,
};

const presets = [notesPreset, untitledPreset] as const;

describe("StreamSwitch.matchStream", () => {
  it("matches user presets and falls back to Untitled when title is null", () => {
    expect(StreamSwitch.matchStream(notesFilter, presets)).toEqual(
      StreamSwitch.presetChoice(notesPreset),
    );

    expect(StreamSwitch.matchStream(untitledPreset.preset_filter, presets)).toEqual(
      StreamSwitch.Choice.preset({
        value: "preset:preset-untitled",
        label: "Untitled",
        filter: untitledPreset.preset_filter,
        isDefault: false,
      }),
    );
  });

  it("matches system streams", () => {
    expect(
      StreamSwitch.matchStream(StreamSettings.systemStreams.properties.filter, presets),
    ).toEqual(StreamSwitch.systemStreams[0]);

    expect(StreamSwitch.matchStream(StreamSettings.systemStreams.rules.filter, presets)).toEqual(
      StreamSwitch.systemStreams[1],
    );

    expect(StreamSwitch.matchStream(StreamSettings.systemStreams.presets.filter, presets)).toEqual(
      StreamSwitch.systemStreams[2],
    );

    expect(StreamSwitch.matchStream(StreamSettings.systemStreams.clients.filter, presets)).toEqual(
      StreamSwitch.systemStreams[3],
    );
  });

  it("recognizes the Files stream by its unarchived file filter", () => {
    const files: Model.Filter = [
      cmp({ val: ["_tag", "=", "file"] }),
      Filters.aliases.unarchived.make(),
    ];

    expect(StreamSwitch.matchStream(files, presets)).toMatchObject({
      value: "system:files",
      label: "Files",
    });
  });

  it("returns undefined for unmatched filters", () => {
    expect(StreamSwitch.matchStream([], presets)).toBeUndefined();
    expect(
      StreamSwitch.matchStream(
        [...notesFilter, cmp({ val: ["body", "contains", "abc"] })],
        presets,
      ),
    ).toBeUndefined();
  });
});

describe("StreamSwitch.switchStream", () => {
  const makeStreamPane = (input: Parameters<typeof PaneSchema.make.stream>[0]) => {
    return decodeStreamPane(PaneSchema.make.stream(input));
  };

  it("switches to Branches and back to a preset in the same pane", () => {
    const current = makeStreamPane({ filter: notesFilter, sort: "updated", view: "snippets" });
    const trailing = decodePane(PaneSchema.make.record({ id: Model.RecordId.make("rec-1") }));
    const switchToBranches = StreamSwitch.switchStream(current, StreamSwitch.branches, false);
    const branches = PaneSchema.make.branches({ paneId: current.paneId });

    expect(switchToBranches({ stack: [current, trailing], index: 0 })).toEqual([
      branches,
      trailing,
    ]);

    const pane = decodePane(branches);

    const switchBack = StreamSwitch.switchStream(
      pane,
      StreamSwitch.presetChoice(notesPreset),
      false,
    );

    expect(switchBack({ stack: [pane, trailing], index: 0 })).toEqual([
      PaneSchema.make.stream({
        paneId: current.paneId,
        filter: notesFilter,
        ...StreamSettings.defaultDisplay,
      }),
      trailing,
    ]);
  });

  it("opens Branches beside the current stream with a fresh pane ID", () => {
    const current = makeStreamPane({ filter: notesFilter, sort: "date" });
    const open = StreamSwitch.switchStream(current, StreamSwitch.branches, true);

    expect(open({ stack: [current], index: 0 })).toEqual([current, PaneSchema.make.branches({})]);
  });

  it("replaces current pane for a preset, preserving view and sort and clearing source", () => {
    const current = makeStreamPane({
      filter: [],
      sort: "updated",
      view: "snippets",
      source: PaneSchema.Source.cases.preset.make({ id: notesPreset.id }),
    });

    const trailing = decodePane(PaneSchema.make.record({ id: Model.RecordId.make("rec-1") }));

    const result = StreamSwitch.switchStream(
      current,
      StreamSwitch.presetChoice(notesPreset),
      false,
    )({ stack: [current, trailing], index: 0 });

    expect(result).toEqual([
      PaneSchema.make.stream({
        paneId: current.paneId,
        filter: notesFilter,
        sort: "updated",
        view: "snippets",
      }),
      trailing,
    ]);
    expect(result?.[0]).not.toHaveProperty("source");
  });

  it("replaces current pane for a system stream, applying system sort, preserving view, and clearing source", () => {
    const current = makeStreamPane({
      filter: notesFilter,
      sort: "date",
      view: "snippets",
      source: PaneSchema.Source.cases.preset.make({ id: notesPreset.id }),
    });

    const result = StreamSwitch.switchStream(
      current,
      StreamSwitch.systemStreams[0],
      false,
    )({ stack: [current], index: 0 });

    expect(result).toEqual([
      PaneSchema.make.stream({
        paneId: current.paneId,
        filter: StreamSettings.systemStreams.properties.filter,
        sort: "updated",
        view: "snippets",
      }),
    ]);
    expect(result?.[0]).not.toHaveProperty("source");
  });

  it("opens a preset in next pane with default display and no source", () => {
    const current = makeStreamPane({
      filter: [],
      sort: "updated",
      view: "snippets",
      source: PaneSchema.Source.cases.preset.make({ id: notesPreset.id }),
    });

    const result = StreamSwitch.switchStream(
      current,
      StreamSwitch.presetChoice(notesPreset),
      true,
    )({ stack: [current], index: 0 });

    expect(result).toEqual([
      current,
      PaneSchema.make.stream({
        ...StreamSettings.defaultDisplay,
        filter: notesFilter,
      }),
    ]);
    expect(result?.[1]).not.toHaveProperty("source");
    expect(result?.[1]).not.toHaveProperty("paneId");
  });

  it("opens a system stream in next pane with system sort and view and no source", () => {
    const current = makeStreamPane({
      filter: notesFilter,
      sort: "date",
      view: "snippets",
    });

    const result = StreamSwitch.switchStream(
      current,
      StreamSwitch.systemStreams[1],
      true,
    )({ stack: [current], index: 0 });

    expect(result).toEqual([
      current,
      PaneSchema.make.stream({ ...StreamSettings.systemStreams.rules }),
    ]);
    expect(result?.[1]).not.toHaveProperty("source");
    expect(result?.[1]).not.toHaveProperty("paneId");
  });
});
