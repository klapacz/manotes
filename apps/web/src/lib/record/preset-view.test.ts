import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import * as Model from "@manotes/model";
import { PresetRecordRepo } from "@manotes/shared/preset-record.repo";
import { MdParse } from "@manotes/shared/prosemirror/md/parse";
import { Effect } from "effect";
import { expect, it } from "vite-plus/test";
import example from "../../../../../docs/task-view.md?raw";
import { PresetView } from "./preset-view";

const id = (value: string) => Model.RecordId.make(value);

const sandbox = () => new CodemodeSandbox({});

it("sorts tasks by priority then state and renders the documented links", async () => {
  const source = PresetRecordRepo.viewSource(MdParse.parse(example).toJSON());

  if (!source) throw new Error("Missing view block");

  const task = (name: string, priority: string, state: string) => ({
    id: id(name),
    props: [
      {
        path: [id("rule:task")],
        propId: id("prop:priority"),
        value: Model.PropValue.cases.enum.make({ val: id("option:priority:urgent") }),
      },
      {
        path: [],
        propId: id("prop:priority"),
        value: Model.PropValue.cases.enum.make({ val: id("option:priority:" + priority) }),
      },
      {
        path: [],
        propId: id("prop:state"),
        value: Model.PropValue.cases.enum.make({ val: id("option:state:" + state) }),
      },
      {
        path: [],
        propId: id("prop:project"),
        value: Model.PropValue.cases.link.make({ val: id("project:web") }),
      },
    ],
  });

  const rows = await Effect.runPromise(
    PresetView.run(sandbox, source, [
      { id: id("missing"), props: [] },
      task("later", "low", "in-progress"),
      task("second", "high", "todo"),
      task("first", "high", "in-progress"),
    ]),
  );

  expect(rows.map((row) => row.Task)).toEqual(["first", "second", "later", "missing"]);
  expect(rows[0]).toEqual({
    Task: "first",
    Priority: "option:priority:high",
    Project: "project:web",
  });
  expect(rows[3]).toEqual({ Task: "missing", Priority: null, Project: null });
});

it("allows links outside the input", async () => {
  const result = await Effect.runPromise(
    PresetView.run(
      sandbox,
      'function transform(records) { return records } function render() { return { Task: "other" } }',
      [{ id: id("task"), props: [] }],
    ),
  );

  expect(result).toEqual([{ Task: "other" }]);
});
