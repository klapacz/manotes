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

it("groups tasks by state and sorts each group by priority", async () => {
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
    ],
  });

  const table = await Effect.runPromise(
    PresetView.run(sandbox, source, [
      { id: id("missing"), props: [] },
      task("later", "low", "in-progress"),
      task("second", "high", "todo"),
      task("first", "high", "in-progress"),
    ]),
  );

  expect(table.columns).toEqual(["Task", "Priority"]);
  expect(Array.from(table.groups.keys())).toEqual([
    "option:state:in-progress",
    "option:state:todo",
    null,
  ]);
  expect(table.groups.get(id("option:state:in-progress"))?.map((row) => row.Task)).toEqual([
    "first",
    "later",
  ]);
  expect(table.groups.get(null)).toEqual([{ Task: "missing", Priority: null, State: null }]);
});

it("allows links outside the input", async () => {
  const result = await Effect.runPromise(
    PresetView.run(
      sandbox,
      'function transform(records) { return records } function render() { return { Task: "other" } }',
      [{ id: id("task"), props: [] }],
    ),
  );

  expect(result.groupBy).toBeNull();
  expect(result.groups.get(null)).toEqual([{ Task: "other" }]);
});
