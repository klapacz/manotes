import * as Model from "@manotes/model";
import { Filters } from "@manotes/shared/record/filters";
import { RecordFormat } from "@manotes/shared/record/format";
import { RecordRepo } from "@manotes/shared/record.repo";
import { DateTime, Effect, Layer, Option, Stream } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { RecordQuery } from "./record-query";

const now = DateTime.makeUnsafe("2026-10-15T12:00:00.000Z");

function preview(opts: {
  id: string;
  tag: Model.RecordTag;
  title: string | null;
  text: string;
}): RecordRepo.Preview {
  return {
    id: Model.RecordId.make(opts.id),
    hasBacklinks: false,
    _tag: opts.tag,
    title: opts.title,
    text: opts.text,
    date: "2026-10-15",
    createdAt: now,
    updatedAt: now,
  };
}

function repoLayer(records: readonly RecordRepo.Preview[]) {
  const unexpectedRead = () => {
    throw new Error("Expected only a preview search");
  };

  return Layer.mock(RecordRepo.Service)({
    findAllNotes: unexpectedRead,
    listStreamRecords: unexpectedRead,
    listViewRecords: unexpectedRead,
    findPreview: unexpectedRead,
    searchPreview: () => ({ exec: Effect.succeed(records), stream: Stream.succeed(records) }),
  });
}

describe("RecordQuery", () => {
  it("prioritizes notes within each match tier while keeping title matches above body matches", async () => {
    const records = [
      preview({ id: "prop-title", tag: "prop", title: "Alpha", text: "Alpha" }),
      preview({ id: "note-title", tag: "note", title: "Alpha", text: "Alpha" }),
      preview({ id: "note-body", tag: "note", title: "Draft", text: "Mentions alpha" }),
      preview({ id: "rule-body", tag: "rule", title: "Check", text: "Mentions alpha" }),
    ];

    const matches = Option.getOrThrow(
      await Effect.runPromise(
        RecordQuery.query({ text: "alpha" }).pipe(
          Stream.runHead,
          Effect.scoped,
          Effect.provide(repoLayer(records)),
        ),
      ),
    );

    const byId = new Map(matches.map((match) => [match.value.value, match.score]));

    expect(matches.map((match) => match.value.value)).toEqual([
      Model.RecordId.make("note-title"),
      Model.RecordId.make("prop-title"),
      Model.RecordId.make("note-body"),
      Model.RecordId.make("rule-body"),
    ]);
    expect(byId.get(Model.RecordId.make("note-title"))!).toBeGreaterThan(
      byId.get(Model.RecordId.make("prop-title"))!,
    );
    expect(byId.get(Model.RecordId.make("prop-title"))!).toBeGreaterThan(
      byId.get(Model.RecordId.make("note-body"))!,
    );
    expect(byId.get(Model.RecordId.make("note-body"))!).toBeGreaterThan(
      byId.get(Model.RecordId.make("rule-body"))!,
    );
  });

  it("adds kind badges only for non-note records when unscoped", async () => {
    const records = [
      preview({ id: "n", tag: "note", title: "Note", text: "Note" }),
      preview({ id: "p", tag: "prop", title: "Priority", text: "Priority" }),
      preview({ id: "o", tag: "owned", title: "High", text: "High" }),
      preview({ id: "r", tag: "rule", title: "Tasks", text: "Tasks" }),
      preview({ id: "s", tag: "preset", title: "Inbox", text: "Inbox" }),
    ];

    const matches = Option.getOrThrow(
      await Effect.runPromise(
        RecordQuery.query({ text: "" }).pipe(
          Stream.runHead,
          Effect.scoped,
          Effect.provide(repoLayer(records)),
        ),
      ),
    );

    expect(matches.map((match) => match.value.badge)).toEqual([
      undefined,
      "Property",
      "Enum option",
      "Rule",
      "Preset",
    ]);
    expect(RecordFormat.kindLabel("note")).toBeUndefined();
    expect(RecordFormat.kindLabel("prop")).toBe("Property");
    expect(RecordFormat.kindLabel("owned")).toBe("Enum option");
    expect(RecordFormat.kindLabel("rule")).toBe("Rule");
    expect(RecordFormat.kindLabel("preset")).toBe("Preset");
  });

  it("hides kind badges when the filter already pins _tag", async () => {
    const records = [
      preview({ id: "r", tag: "rule", title: "Tasks", text: "Tasks" }),
      preview({ id: "o", tag: "owned", title: "High", text: "High" }),
    ];

    const ruleMatches = Option.getOrThrow(
      await Effect.runPromise(
        RecordQuery.scoped({
          filter: [Model.makeFilterExpr.cmp({ val: ["_tag", "=", "rule"] })],
        })({ text: "" }).pipe(Stream.runHead, Effect.scoped, Effect.provide(repoLayer(records))),
      ),
    );

    expect(ruleMatches.every((match) => match.value.badge === undefined)).toBe(true);

    const enumMatches = Option.getOrThrow(
      await Effect.runPromise(
        RecordQuery.scoped({
          filter: [Filters.enumOptions.make(Model.RecordId.make("status"))],
        })({ text: "" }).pipe(Stream.runHead, Effect.scoped, Effect.provide(repoLayer(records))),
      ),
    );

    expect(enumMatches.every((match) => match.value.badge === undefined)).toBe(true);
  });
});
