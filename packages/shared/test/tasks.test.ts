import * as Api from "@manotes/api";
import * as Model from "@manotes/model";
import { readFile } from "node:fs/promises";
import { Console, Effect } from "effect";
import { expect, it, vi } from "vite-plus/test";
import type { HostApi } from "@manotes/shared/execute-api";
import { ExecuteScript } from "@manotes/shared/execute-script";
import { NodeTestRuntime } from "./node-runtime";
import { Attrs } from "@manotes/shared/attrs.service";

it("lists active tasks by state and priority using the task script", async () => {
  const script = await readFile(new URL("../../../scripts/tasks", import.meta.url), "utf8");
  const source = script.split("<<'JS'\n")[1]?.replace(/\nJS\s*$/, "");

  if (source === undefined) throw new Error("Missing task board script");

  const api = {
    list: vi.fn<HostApi["list"]>(async () => {
      return [
        task("HIGH", "in-progress", "high"),
        { ...task("TODO", "todo", "mid"), title: "Write CLI docs" },
        task("DONE", "done", "urgent"),
        task("URGT", "in-progress", "urgent"),
        { ...task("MISS", "todo", "low"), props: { top: [], groups: [] } },
      ];
    }),
    listProps: vi.fn<HostApi["listProps"]>(async () => []),
    editRecord: vi.fn<HostApi["editRecord"]>(async () => undefined),
    createRecord: vi.fn<HostApi["createRecord"]>(async () => Model.RecordId.make("unused")),
  };

  const output: string[] = [];

  await Effect.runPromise(
    ExecuteScript.run(source, "tasks.js", api, NodeTestRuntime.unexpectedDownload).pipe(
      Effect.provideService(ExecuteScript.Sandbox, NodeTestRuntime.nodeSandbox),
      Effect.provideService(Console.Console, {
        ...console,
        log: (...args) => {
          output.push(...args.map(String));
        },
      }),
    ),
  );

  expect(output[0]).toBe("🚧 In progress (2)\n");
  expect(output[1]).toContain("URGT Task URGT 2026-11-08");
  expect(output[2]).toContain("HIGH Task HIGH 2026-11-08");
  expect(output[3]).toBe("📋 Todo (1)\n");
  expect(output[4]).toContain("TODO Write CLI docs 2026-11-08");
  expect(output[4]).toContain("💻 CLI · 🟡 Mid");
  expect(output[4]).toContain("Task context.");
  expect(output).toHaveLength(5);
  expect(output.join("\n")).not.toContain("record-");
  expect(api.list).toHaveBeenCalledWith(
    {
      filter: [
        Model.makeFilterExpr.cmp({ val: ["_tag", "=", "note"] }),
        Model.makeFilterExpr.cmp({
          val: [
            ["prop", Model.RecordId.make("prop:kind")],
            "=",
            Model.PropValue.cases.enum.make({ val: Model.RecordId.make("option:kind:task") }),
          ],
        }),
        Model.makeFilterExpr.cmp({
          val: [
            ["prop", Model.RecordId.make("builtin:archived")],
            "=",
            Model.PropValue.cases.bool.make({ val: false }),
          ],
        }),
        Model.makeFilterExpr.or({
          val: ["in-progress", "todo"].map((state) => {
            return Model.makeFilterExpr.cmp({
              val: [
                ["prop", Model.RecordId.make("prop:state")],
                "=",
                Model.PropValue.cases.enum.make({
                  val: Model.RecordId.make(`option:state:${state}`),
                }),
              ],
            });
          }),
        }),
      ],
    },
    expect.any(AbortSignal),
  );
  expect(api.editRecord).not.toHaveBeenCalled();
  expect(api.createRecord).not.toHaveBeenCalled();
});

function task(id: string, state: string, priority: "urgent" | "high" | "mid" | "low"): Api.Record {
  return Api.Record.cases.note.make({
    props: {
      top: [
        prop("id", "text", id, id),
        prop("kind", "enum", "option:kind:task", "Task"),
        prop("state", "enum", `option:state:${state}`, state),
        prop(
          "priority",
          "enum",
          `option:priority:${priority}`,
          { urgent: "🔥 Urgent", high: "🔴 High", mid: "🟡 Mid", low: "🟢 Low" }[priority],
        ),
        prop("project", "link", "project:cli", "💻 CLI"),
      ],
      groups: [],
    },
    id: Model.RecordId.make(`record-${id}`),
    title: `Task ${id}`,
    text: "Task context.",
    date: "2026-11-08",
    createdAt: "2026-11-08T10:00:00.000Z",
    updatedAt: "2026-11-08T10:00:00.000Z",
    markdown: `# Task ${id}\n\nTask context.\n`,
    snippets: ["Task context."],
  });
}

function prop(
  name: string,
  type: "enum" | "link" | "text",
  value: string,
  label: string,
): Api.Record["props"]["top"][number] {
  return {
    propId: Model.RecordId.make(`prop:${name}`),
    label: name,
    def: null,
    expectation: null,
    value: {
      state: Attrs.ValueState.Valid({
        value: Model.PropValue.cases[type].make({ val: Model.RecordId.make(value) }),
      }),
      label,
    },
  };
}
