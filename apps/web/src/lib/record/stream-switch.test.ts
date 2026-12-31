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

const [documents, , properties, rules] = StreamSwitch.managementStreams;

describe("StreamSwitch.presetChoices", () => {
  it("places defaults first and sorts the remaining presets by display name", () => {
    const books = { ...untitledPreset, id: Model.RecordId.make("books"), title: "Books" };
    const choices = StreamSwitch.presetChoices([untitledPreset, books, notesPreset]);

    expect(choices.map((choice) => choice.label)).toEqual(["Notes", "Books", "Untitled"]);
  });
});

describe("stream identity", () => {
  it("keeps the preset identity while narrowing its results", () => {
    const search = Filters.body.make("tasks");

    const pane = decodeStreamPane(
      PaneSchema.make.stream({
        stream: PaneSchema.Stream.cases.preset.make({ id: notesPreset.id }),
        filter: [search],
      }),
    );

    const preset = StreamSwitch.choiceFor(pane.stream, presets);
    expect(StreamSwitch.filter(pane.filter, preset)).toEqual([...notesFilter, search]);
    expect(pane.filter).toEqual([search]);
    expect(
      StreamSwitch.sidebarPane({
        firstPane: pane,
        lastStream: undefined,
        choice: StreamSwitch.presetChoice(notesPreset),
      }),
    ).toBe(pane);
  });

  it("never infers Documents or a user preset from identical filters", () => {
    const pane = decodeStreamPane(PaneSchema.make.stream({ filter: notesFilter }));
    expect(StreamSwitch.matchesChoice(pane, documents)).toBe(false);
    expect(StreamSwitch.matchesChoice(pane, StreamSwitch.presetChoice(notesPreset))).toBe(false);
    expect(StreamSwitch.filter(pane.filter, undefined)).toBe(pane.filter);
  });

  it("keeps OR groups intact on both sides of the preset AND", () => {
    const saved = Model.makeFilterExpr.or({ val: notesFilter });

    const extra = Model.makeFilterExpr.or({
      val: [Filters.body.make("one"), Filters.body.make("two")],
    });

    const preset = StreamSwitch.presetChoice({ ...notesPreset, preset_filter: [saved] });
    expect(StreamSwitch.filter([extra], preset)).toEqual([saved, extra]);
    expect(preset.filter).toEqual([saved]);
  });

  it("uses the current preset definition by ID even when two filters are identical", () => {
    const other = { ...notesPreset, id: untitledPreset.id, title: "Other" };
    const stream = PaneSchema.Stream.cases.preset.make({ id: other.id });
    expect(StreamSwitch.choiceFor(stream, [notesPreset, other])?.label).toBe("Other");
    expect(StreamSwitch.choiceFor(stream, presets)?.label).toBe("Untitled");
    expect(StreamSwitch.choiceFor(stream, [notesPreset])).toBeUndefined();
  });

  it("keeps system and preset IDs separate even when their strings match", () => {
    const preset = { ...notesPreset, id: Model.RecordId.make("files") };
    const system = PaneSchema.Stream.cases.system.make({ id: "files" });
    const saved = PaneSchema.Stream.cases.preset.make({ id: preset.id });
    expect(StreamSwitch.choiceFor(system, [preset])?.label).toBe("Files");
    expect(StreamSwitch.choiceFor(saved, [preset])?.label).toBe("Notes");
    expect(StreamSwitch.choiceFor(PaneSchema.independent, [preset])).toBeUndefined();
    expect(Schema.is(PaneSchema.SystemId)("unknown")).toBe(false);
  });

  it("keeps each built-in stream selected while filtering", () => {
    const search = Filters.body.make("tasks");

    for (const stream of StreamSwitch.managementStreams) {
      const pane = decodeStreamPane(
        PaneSchema.make.stream({
          stream: PaneSchema.Stream.cases.system.make({ id: stream.id }),
          filter: [search],
        }),
      );

      expect(StreamSwitch.matchesChoice(pane, stream)).toBe(true);
      expect(
        StreamSwitch.filter(pane.filter, StreamSwitch.choiceFor(pane.stream, presets)),
      ).toEqual([...stream.filter, search]);
    }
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
        stream: PaneSchema.Stream.cases.preset.make({ id: notesPreset.id }),
        filter: [],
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
        stream: PaneSchema.Stream.cases.preset.make({ id: notesPreset.id }),
        filter: [],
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
      properties,
      false,
    )({ stack: [current], index: 0 });

    expect(result).toEqual([
      PaneSchema.make.stream({
        paneId: current.paneId,
        stream: PaneSchema.Stream.cases.system.make({ id: properties.id }),
        filter: [],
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
        stream: PaneSchema.Stream.cases.preset.make({ id: notesPreset.id }),
        filter: [],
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

    const result = StreamSwitch.switchStream(current, rules, true)({ stack: [current], index: 0 });

    expect(result).toEqual([
      current,
      PaneSchema.make.stream({
        stream: PaneSchema.Stream.cases.system.make({ id: rules.id }),
        filter: [],
        sort: "updated",
        view: "full",
      }),
    ]);
    expect(result?.[1]).not.toHaveProperty("source");
    expect(result?.[1]).not.toHaveProperty("paneId");
  });
});

describe("sidebar stream navigation", () => {
  const firstPane = decodeStreamPane(
    PaneSchema.make.stream({ stream: PaneSchema.Stream.cases.system.make({ id: documents.id }) }),
  );

  const second = decodeStreamPane(PaneSchema.make.stream({ sort: "updated", view: "snippets" }));
  const record = decodePane(PaneSchema.make.record({ id: Model.RecordId.make("rec-1") }));

  it("keeps a matching first pane even when another stream has focus", () => {
    const choice = StreamSwitch.presetChoice(notesPreset);

    expect(StreamSwitch.sidebarPane({ firstPane, lastStream: second, choice })).toMatchObject({
      stream: PaneSchema.Stream.cases.preset.make({ id: notesPreset.id }),
      filter: [],
    });
    expect(StreamSwitch.sidebarPane({ firstPane, lastStream: second, choice: documents })).toBe(
      firstPane,
    );
  });

  it("keeps Branches when it is first and another stream has focus", () => {
    const branches = decodePane(PaneSchema.make.branches({}));

    expect(
      StreamSwitch.sidebarPane({
        firstPane: branches,
        lastStream: second,
        choice: StreamSwitch.branches,
      }),
    ).toBe(branches);
  });

  it("keeps the active stream when focus moves to a record or the sidebar", () => {
    const stack = [firstPane, second, record] as const;

    const active = StreamSwitch.resolveLastStream({
      stack,
      focusedPaneId: second.paneId,
      previousStreamId: undefined,
    });

    expect(active).toBe(second);

    const onRecord = StreamSwitch.resolveLastStream({
      stack,
      focusedPaneId: record.paneId,
      previousStreamId: active?.paneId,
    });

    expect(onRecord).toBe(second);

    const lastStream = StreamSwitch.resolveLastStream({
      stack,
      focusedPaneId: undefined,
      previousStreamId: onRecord?.paneId,
    });

    expect(lastStream).toBe(second);

    const choice = StreamSwitch.presetChoice(untitledPreset);
    expect(StreamSwitch.sidebarPane({ firstPane, lastStream, choice })).toEqual(
      PaneSchema.make.stream({
        paneId: second.paneId,
        stream: PaneSchema.Stream.cases.preset.make({ id: untitledPreset.id }),
        filter: [],
        sort: "updated",
        view: "snippets",
      }),
    );
  });

  it("does not reuse Branches when the last stream closes", () => {
    const branches = decodePane(PaneSchema.make.branches({}));

    const lastStream = StreamSwitch.resolveLastStream({
      stack: [record, branches],
      focusedPaneId: record.paneId,
      previousStreamId: firstPane.paneId,
    });

    expect(lastStream).toBeUndefined();
    expect(StreamSwitch.sidebarPane({ firstPane: record, lastStream, choice: properties })).toEqual(
      PaneSchema.make.stream({
        stream: PaneSchema.Stream.cases.system.make({ id: properties.id }),
        filter: [],
        sort: "updated",
        view: "full",
      }),
    );
  });

  it("preserves the current display when selecting the same system stream", () => {
    const lastStream = decodeStreamPane(
      PaneSchema.make.stream({
        stream: PaneSchema.Stream.cases.system.make({ id: properties.id }),
        sort: "date",
      }),
    );

    expect(StreamSwitch.sidebarPane({ firstPane, lastStream, choice: properties })).toBe(
      lastStream,
    );
  });

  it("opens a new stream from a standalone record", () => {
    const lastStream = StreamSwitch.resolveLastStream({
      stack: [record],
      focusedPaneId: record.paneId,
      previousStreamId: undefined,
    });

    expect(lastStream).toBeUndefined();
    expect(StreamSwitch.sidebarPane({ firstPane: record, lastStream, choice: properties })).toEqual(
      PaneSchema.make.stream({
        stream: PaneSchema.Stream.cases.system.make({ id: properties.id }),
        filter: [],
        sort: "updated",
        view: "full",
      }),
    );
  });

  it("opens a new stream from the database", () => {
    expect(
      StreamSwitch.sidebarPane({ firstPane: undefined, lastStream: undefined, choice: properties }),
    ).toEqual(
      PaneSchema.make.stream({
        stream: PaneSchema.Stream.cases.system.make({ id: properties.id }),
        filter: [],
        sort: "updated",
        view: "full",
      }),
    );
  });
});
