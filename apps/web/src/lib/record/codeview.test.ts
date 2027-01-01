import { Temporal } from "temporal-polyfill";
import { RecordFormat } from "@manotes/shared/record/format";
import type { UpdateOp } from "@manotes/api";
import * as Model from "@manotes/model";
import { PresetRecordRepo } from "@manotes/shared/preset-record.repo";
import { MdParse } from "@manotes/shared/prosemirror/md/parse";
import { Effect, Predicate, Queue, Schema, Stream } from "effect";
import { expect, it, vi, onTestFinished } from "vite-plus/test";
import example from "../../../../../docs/task-view.md?raw";
import {
  type Accessor,
  createRoot,
  getOwner,
  createSignal,
  flush,
  onCleanup,
  resolve,
  until,
} from "solid-js";
import { createEffectStream } from "../atom-bridge";
import { widgets, type Renderer } from "./codeview-ui";
import type { Rows } from "./codeview-bridge";
import { CodeviewRt } from "./codeview-rt";

// Lucide components require a browser. The sandbox only uses the module's export names.
vi.mock("../../components/icons", () => ({ PlusIcon: true, ApplyIcon: true }));

// A recording renderer for testing the same host constructors without mounting editors.
type Widget = typeof Widget.Type;

interface Children extends ReadonlyArray<Widget> {}

const children: Schema.Codec<Children, unknown> = Schema.suspend(() => Schema.Array(Widget));

const Widget = widgets(children);

type Regions = ReadonlyMap<number, readonly Widget[]>;

function recorder() {
  const readers = new Map<number, Accessor<readonly Widget[]>>();
  let previous: Regions = new Map();

  const build: Renderer<Widget> = (props, _click, region) => {
    if (Predicate.isTagged(props, "region")) readers.set(props.id, region(props.id));

    return props;
  };

  function snapshot(root: Accessor<readonly Widget[]>) {
    flush();
    const next = new Map<number, readonly Widget[]>([[0, root()]]);

    function visit(items: readonly Widget[]) {
      for (const item of items) {
        if (Widget.guards.region(item)) {
          const value = readers.get(item.id)?.();

          if (!value) throw new Error("Missing region");
          next.set(item.id, value);
          visit(value);
        }

        if ("content" in item) visit(item.content);

        if (Widget.guards.surface(item)) visit(item.header);

        if (Widget.guards.fields(item)) for (const entry of item.entries) visit(entry.details);
      }
    }

    visit(root());

    if (
      next.size !== previous.size ||
      [...next].some(([id, items]) => items !== previous.get(id))
    ) {
      previous = next;
    }

    return previous;
  }

  return { build, snapshot };
}

function widget<T extends Widget["_tag"]>(item: Widget | undefined, tag: T) {
  if (!Predicate.isTagged(item, tag)) throw new Error(`Expected ${tag}, got ${item?._tag}`);

  return item;
}

const id = (value: string) => Model.RecordId.make(value);

it("patches only the signal reader, preserving siblings and retiring old callbacks", async () => {
  const render = make(`
    const open = ui.signal(false)
    return [
      ui.surface({header: "Overview", content: ui.fields({Count: () => api.stream().length})}),
      () => [ui.button(open() ? "Close" : "Edit", async () => open.toggle()), open() && ui.editor("one")],
    ]
  `);

  const initial = await render();
  expect(find(initial, Widget.guards.surface).content).toMatchObject([
    { entries: [{ term: "Count" }] },
  ]);
  const edit = widget(initial.get(2)?.[0], "button");
  const opened = await render(edit.action);
  expect(opened.get(0)).toBe(initial.get(0));
  expect(opened.get(1)).toBe(initial.get(1));
  expect(opened.get(2)?.[1]).toHaveProperty("id", "one");
  expect(await render(edit.action)).toBe(opened);

  const updated = await render({ id: 0, rows: [{ id: id("two"), title: null, props: [] }] });

  expect(updated.get(1)?.[0]).toHaveProperty("text", "1");
  expect(updated.get(2)).toBe(opened.get(2));
});

it("shares derived values, tracks changing dependencies and skips unchanged memo results", async () => {
  const render = make(`
    const other = ui.signal(false)
    const left = ui.signal(1)
    const right = ui.signal(4)
    let calls = 0
    const selected = ui.memo(() => {
      calls++
      return (other() ? right() : left()) % 2
    })
    const label = ui.memo(() => selected() ? "odd" : "even")
    return [
      ui.button("Left", () => left.update(n => n + 2)),
      ui.button("Right", () => right.update(n => n + 1)),
      ui.button("Toggle", other.toggle),
      () => label(),
      () => selected(),
      ui.button("Check", () => { if (calls !== 4) throw Error(String(calls)) }),
    ]
  `);

  const initial = await render();
  const buttons = initial.get(0)?.filter(Widget.guards.button) ?? [];
  const press = (index: number) => render(buttons[index]!.action);
  expect(find(initial, Widget.guards.text).text).toBe("odd");
  expect(await press(0)).toBe(initial);
  const other = await press(2);
  expect(find(other, Widget.guards.text).text).toBe("even");
  expect(await press(0)).toBe(other);
  expect(find(await press(1), Widget.guards.text).text).toBe("odd");
  await press(3);
});

it("renders a signal as a native child and reads updated memos within a click", async () => {
  const render = make(`
    const count = ui.signal(1)
    const doubled = ui.memo(() => count() * 2)
    return [count, ui.button("Change", () => {
      count.set(3)
      if (doubled() !== 6) throw Error("Stale memo")
    })]
  `);

  const initial = await render();
  expect(find(initial, Widget.guards.text).text).toBe("1");
  const changed = await render(find(initial, Widget.guards.button).action);
  expect(find(changed, Widget.guards.text).text).toBe("3");
});

it("updates a shared stream memo through the pane's Solid subscription and disposes it on unmount", async () => {
  const changes = Effect.runSync(Queue.unbounded<Rows>());

  const script = `
    const titles = ui.memo(() => api.stream().map(row => row.title))
    return [() => titles().join(", "), () => titles().length]
  `;

  const runtime = () => ({ runFork: Effect.runFork });
  const stopped = vi.fn();
  const readers: Accessor<readonly Widget[]>[] = [];

  const { result, dispose } = createRoot((dispose) => {
    const owner = getOwner();

    const result = createEffectStream(runtime, () => {
      return CodeviewRt.stream<Widget>({
        source: script,
        api: recordsApi,
        owner,
        useRows: () => {
          return createEffectStream(runtime, () => {
            return Stream.fromQueue(changes).pipe(Stream.ensuring(Effect.sync(stopped)));
          });
        },
        build: (props, _send, read) => {
          if (Predicate.isTagged(props, "region")) readers.push(read(props.id));

          return props;
        },
      });
    });

    return { result, dispose };
  });

  const row = { id: id("a"), title: "First", props: [] };

  try {
    const first = resolve(result);
    await Effect.runPromise(Queue.offer(changes, [row]));
    expect((await first).error).toBeUndefined();
    expect(readers.map((read) => read())).toMatchObject([[{ text: "First" }], [{ text: "1" }]]);
    await Effect.runPromise(Queue.offer(changes, [row, { ...row, id: id("b"), title: "Second" }]));
    await until(
      () => {
        const value = readers[1]?.()[0];

        return Predicate.isTagged(value, "text") && value.text === "2";
      },
      { timeout: 1000 },
    );
    expect(readers[0]?.()).toMatchObject([{ text: "First, Second" }]);
  } finally {
    dispose();
  }

  await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(1));
});

it("reports a failed start once and releases its query", async () => {
  const stopped = vi.fn();

  const views = CodeviewRt.stream<Widget>({
    source: 'ui.memo(() => api.stream().length); throw Error("setup failed")',
    api: recordsApi,
    owner: null,
    useRows: () => {
      onCleanup(stopped);

      return () => [];
    },
    build: recorder().build,
  });

  const results = await Effect.runPromise(Stream.runCollect(views));
  expect(results).toMatchObject([{ error: expect.stringContaining("setup failed") }]);
  expect(stopped).toHaveBeenCalledOnce();
});

it("rejects async transformations", async () => {
  const invalid = make("const x=ui.memo(async()=>api.list());return x");
  await expect(invalid()).rejects.toBeInstanceOf(CodeviewRt.ViewError);
});

function expand(view: Regions, items: readonly Widget[]): Widget[] {
  return items.flatMap((item) => {
    return Widget.guards.region(item) ? expand(view, view.get(item.id) ?? []) : [item];
  });
}

function rootItems(view: Regions) {
  return expand(view, view.get(0) ?? []);
}

it("uses Solid For to retain keyed rows on reorder and retire changed and removed actions", async () => {
  const a = { id: id("a"), title: "A", props: [] };
  const b = { id: id("b"), title: "B", props: [] };

  const render = make(
    `
    const selected = ui.signal("none")
    return [
      selected,
      ui.for(() => api.stream(), task => task.id, task =>
        ui.button(task.title, () => selected.set(task.title))
      ),
    ]
  `,
    [a, b],
  );

  const first = await render();
  const [left, right] = rootItems(first).filter(Widget.guards.button);

  if (!left || !right) throw Error("Missing rows");
  const reordered = await render({ id: 0, rows: [b, a] });
  const buttons = rootItems(reordered).filter(Widget.guards.button);
  expect(buttons[0]).toBe(right);
  expect(buttons[1]).toBe(left);
  const updated = await render({ id: 0, rows: [{ ...b, title: "B2" }] });
  const [changed] = rootItems(updated).filter(Widget.guards.button);

  if (!changed) throw Error("Missing changed row");
  expect(changed.content).toMatchObject([{ text: "B2" }]);

  for (const previous of [left, right]) {
    const stale = await render(previous.action);
    expect(rootItems(stale)[0]).toMatchObject({ text: "none" });
  }

  expect(rootItems(await render(changed.action))[0]).toMatchObject({
    text: "B2",
  });
  const empty = await render({ id: 0, rows: [] });
  expect(rootItems(empty)).toHaveLength(1);
});

it("uses Solid Show to mount only the active branch and dispose its nested list", async () => {
  const render = make(`
    const enabled = ui.signal(false)
    const value = ui.signal("empty")
    return [
      value,
      ui.button("Toggle", enabled.toggle),
      ui.show(enabled,
        () => ui.for(["A", "B"], label => ui.button(label, () => value.set(label))),
        () => {
          if (enabled()) throw Error("Eager fallback")
          return "Nothing"
        }
      ),
    ]
  `);

  const initial = await render();
  expect(rootItems(initial)[2]).toMatchObject({ text: "Nothing" });
  const toggle = find(initial, Widget.guards.button);
  const visible = await render(toggle.action);
  const row = rootItems(visible).filter(Widget.guards.button)[1];

  if (!row) throw Error("Missing visible branch");
  expect(row.content).toMatchObject([{ text: "A" }]);
  const hidden = await render(toggle.action);
  expect(rootItems(hidden)[2]).toMatchObject({ text: "Nothing" });
  const stale = await render(row.action);
  expect(rootItems(stale)[0]).toMatchObject({ text: "empty" });
});

it("rejects duplicate keys", async () => {
  const render = make("return ui.for([1, 1], n => n)");
  await expect(render()).rejects.toThrow("keys must be unique");
});

it("runs the documented task view with script-defined table sections and a filtered stream link", async () => {
  const source = PresetRecordRepo.viewSource(MdParse.parse(example).toJSON());

  if (!source) throw new Error("Missing view block");

  const task = (name: string, title: string, priority: string, state: string) => ({
    id: id(name),
    title,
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

  const records = [
    {
      id: id("grouped-only"),
      title: null,
      props: [
        {
          path: [id("rule:task")],
          propId: id("prop:state"),
          value: Model.PropValue.cases.enum.make({ val: id("option:state:todo") }),
        },
      ],
    },
    task("later", "Alpha", "low", "in-progress"),
    task("second", "Work", "high", "todo"),
    task("first", "Zulu", "high", "in-progress"),
    task("third", "Bravo", "high", "in-progress"),
  ];

  const edit = vi.fn((_id: Model.RecordId, _ops: readonly UpdateOp[]) => Effect.void);

  const render = make(source, records, { ...recordsApi, editRecord: edit });

  const result = await render();
  const table = find(result, Widget.guards.table);
  const groups = expand(result, table.content).map((group) => widget(group, "tbody"));
  const stack = find(result, Widget.guards.stack);
  expect(stack.gap).toBe("lg");
  expect(stack.content.map((item) => item._tag)).toEqual(["region", "surface", "region"]);
  const surface = widget(stack.content[1], "surface");
  expect(surface.header).toHaveLength(0);

  const labels = groups.map((group) => {
    const header = widget(group.content[0], "tr");
    const cell = widget(header.content[0], "th");
    expect(cell).toMatchObject({ variant: "muted", colSpan: 3 });

    return expand(result, cell.content);
  });

  expect(labels).toMatchObject([
    [{ target: { id: "option:state:in-progress" } }, { text: "3" }],
    [{ target: { id: "option:state:todo" } }, { text: "1" }],
    [{ text: "No state" }, { text: "1" }],
  ]);

  const firstRows = expand(result, groups[0]!.content)
    .slice(1)
    .map((row) => widget(row, "tr"));

  const links = firstRows.map((row) => {
    expect(row.content[1]).toHaveProperty("align", "right");
    const cell = widget(row.content[0], "td");

    return cell.content[0];
  });

  expect(links).toMatchObject([
    { target: { id: "third" }, variant: "emphasized" },
    { target: { id: "first" } },
    { target: { id: "later" } },
  ]);
  const fields = widget(surface.content[0], "fields");
  expect(fields.entries.map((entry) => entry.term)).toEqual(["Notes", "Done"]);
  const notes = widget(fields.entries[0]?.details[0], "link");
  expect(notes.variant).toBe("muted");
  expect(notes.target._tag).toBe("stream");
  expect(notes.target).toMatchObject({
    sort: "date",
    view: "full",
    filter: [
      { val: ["_tag", "=", "note"] },
      { val: [["link", "->", "journal"], "exists", true] },
      { val: [["prop", "builtin:archived"], "=", { val: false }] },
    ],
  });

  const older = { id: id("older-note"), title: null, props: [] };
  const newer = { id: id("newer-note"), title: null, props: [] };
  const withNotes = await render({ id: 1, rows: [newer, older] });
  expect(find(withNotes, Widget.guards.editor).id).toBe(newer.id);
  const renamed = await render({ id: 1, rows: [{ ...newer, title: "Work" }] });
  expect(find(renamed, Widget.guards.editor)).toBe(find(withNotes, Widget.guards.editor));
  const remaining = await render({ id: 1, rows: [older] });
  expect(find(remaining, Widget.guards.editor).id).toBe(older.id);
  const withoutNotes = await render({ id: 1, rows: [] });
  expect([...withoutNotes.values()].flat().some(Widget.guards.editor)).toBe(false);
  expect(find(withoutNotes, Widget.guards.table)).toBe(table);

  const firstRow = firstRows[0]!;
  expect(firstRow.content[2]).toMatchObject({
    align: "right",
    content: [{ target: { id: "option:priority:high", symbol: "🔴" } }],
  });
  const actions = widget(firstRow.content[1], "td");
  const done = widget(actions.content[0], "button");
  expect(done.content).toMatchObject([{ name: "ApplyIcon" }]);
  expect(done.ariaLabel).toBe("Mark done");
  const today = Temporal.Now.plainDateISO();
  await render(done.action);
  expect(edit).toHaveBeenCalledWith("third", [
    expect.objectContaining({
      kind: "prop.set",
      propId: "prop:state",
      value: Model.PropValue.cases.enum.make({ val: id("option:state:done") }),
    }),
    expect.objectContaining({
      kind: "prop.set",
      propId: "prop:done-at",
      value: Model.PropValue.cases.date.make({ val: today.toString() }),
    }),
  ]);

  function completed(name: string, days: number) {
    const item = task(name, name, "low", "done");
    const val = today.subtract({ days }).toString();

    return {
      ...item,
      props: [
        ...item.props,
        { path: [], propId: id("prop:done-at"), value: Model.PropValue.cases.date.make({ val }) },
      ],
    };
  }

  const rows = [
    task("active", "Active", "low", "todo"),
    completed("today", 0),
    completed("yesterday", 1),
    completed("six-days", 6),
    completed("seven-days", 7),
    task("undated", "Undated", "low", "done"),
  ];

  const updated = await render({ id: 0, rows });

  function titles(view: Regions) {
    const table = find(view, Widget.guards.table);

    return expand(view, table.content)
      .filter(Widget.guards.tbody)
      .flatMap((group) => {
        return expand(view, group.content)
          .slice(1)
          .filter(Widget.guards.tr)
          .map((row) => {
            const cell = widget(row.content[0], "td");
            const link = widget(cell.content[0], "link");

            if (!Predicate.isTagged(link.target, "record")) throw new Error("Missing record link");

            return link.target.id;
          });
      });
  }

  function select(view: Regions, value: string) {
    const picker = find(view, Widget.guards.picker);
    const option = picker.options.find((option) => option.value === value);

    if (!option) throw new Error("Missing option");

    return render(option.action);
  }

  const picker = find(updated, Widget.guards.picker);
  expect(picker.value).toBe("today");
  expect(picker.options.map((option) => option.label)).toEqual([
    "Today",
    "Last two days",
    "Last week",
    "All time",
  ]);
  expect(titles(updated)).toEqual(["active", "today"]);

  const completedGroup = widget(
    expand(updated, find(updated, Widget.guards.table).content).at(-1),
    "tbody",
  );

  const todayRow = expand(updated, completedGroup.content)[1];
  expect(todayRow).toMatchObject({
    content: [
      { content: [{ target: { id: "today" } }] },
      { align: "right", variant: "muted", content: [{ text: "Today" }] },
      { content: [{ target: { id: "option:priority:low", symbol: "🔵" } }] },
    ],
  });
  const twoDays = await select(updated, "two-days");
  expect(expand(twoDays, completedGroup.content)[1]).toBe(todayRow);
  expect(titles(twoDays)).toEqual(["active", "today", "yesterday"]);
  const week = await select(twoDays, "week");
  expect(titles(week)).toEqual(["active", "six-days", "today", "yesterday"]);
  expect(await select(updated, "all")).toBe(week);
  const all = await select(week, "all");
  expect(titles(all)).toEqual([
    "active",
    "seven-days",
    "six-days",
    "today",
    "undated",
    "yesterday",
  ]);
  expect(edit).toHaveBeenCalledTimes(1);
  const empty = await render({ id: 0, rows: [] });
  expect(find(empty, Widget.guards.text).text).toBe("No matching tasks.");
  expect(titles(await render({ id: 0, rows: [rows[0]!] }))).toEqual(["active"]);
});

it("keeps link variants separate from navigation targets", async () => {
  const render = make(`
    return [
      ui.link({ _tag: "record", id: "task" }),
      ui.link({ _tag: "stream", filter: [], variant: "primary" }),
    ]
  `);

  const result = await render();
  const links = result.get(0)?.filter(Widget.guards.link);
  expect(links).toMatchObject([
    { variant: "muted", target: { id: "task" } },
    { variant: "primary", target: { filter: [], sort: "date", view: "full" } },
  ]);
  expect(links?.[1]?.target).not.toHaveProperty("variant");

  const invalid = make('return ui.link({ _tag: "record", id: "task", variant: "bold" })');
  await expect(invalid()).rejects.toBeInstanceOf(CodeviewRt.ViewError);
});

it("uses the stream filter schema and display settings", async () => {
  const render = make(`
    return ui.link({ _tag:"stream", filter:[{_tag:"cmp", val:["title","exists",true]}], sort:"updated", view:"snippets" })
  `);

  const result = await render();
  expect(find(result, Widget.guards.link).target).toMatchObject({
    sort: "updated",
    view: "snippets",
    filter: [{ val: ["title", "exists", true] }],
  });

  const invalid = make(
    'return ui.link({ _tag:"stream", filter:[{_tag:"cmp",val:["body","invalid",true]}] })',
  );

  await expect(invalid()).rejects.toBeInstanceOf(CodeviewRt.ViewError);
});

it("shares omitted and empty filters and validates custom filters", async () => {
  const render = make(`
    return () => [api.stream().length, api.stream([]).length]
  `);

  await render();

  const result = await render({ id: 0, rows: [{ id: id("task"), title: null, props: [] }] });

  expect(result.get(1)).toMatchObject([{ text: "1" }, { text: "1" }]);

  const invalid = make('return () => api.stream([{_tag:"cmp", val:["title","invalid",true]}])');
  await expect(invalid()).rejects.toBeInstanceOf(CodeviewRt.ViewError);
});

it("shares an explicit query across readers and releases it after the last reader disappears", async () => {
  const script = `
    const filter = [{_tag:"cmp",val:["title","exists",true]}]
    const show = ui.signal(true)
    return [
      ui.button("Toggle", show.toggle),
      () => api.stream().length,
      () => show() && api.stream(filter).length,
      () => show() && api.stream([...filter]).map(row => row.title),
    ]
  `;

  const row = { id: id("project"), title: "Project", props: [] };
  const named = [Model.makeFilterExpr.cmp({ val: ["title", "exists", true] })];
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const changes = yield* Queue.unbounded<(typeof row)[]>();
        let starts = 0;
        let stops = 0;

        const { build, snapshot } = recorder();
        let click: (id: number) => void = () => {};

        const views = CodeviewRt.stream<Widget>({
          source: script,
          api: recordsApi,
          owner: null,
          useRows: (filter) => {
            return createEffectStream(
              () => ({ runFork: Effect.runFork }),
              () => {
                if (!filter.length) return Stream.succeed([]);

                expect(filter).toEqual(named);
                starts++;

                return Stream.fromQueue(changes).pipe(Stream.ensuring(Effect.sync(() => stops++)));
              },
            );
          },
          build: (props, send, read) => {
            click = send;

            return build(props, send, read);
          },
        }).pipe(
          Stream.map((result) => ({
            regions: result.content ? snapshot(result.content) : undefined,
            error: result.error,
          })),
        );

        const pull = yield* Stream.toPull(views);
        yield* Queue.offer(changes, [row]);
        const [initial] = yield* pull;

        if (!initial.regions) throw new Error(initial.error);
        const readers = initial.regions.get(0)?.filter(Widget.guards.region);

        const [allRecords, count, titles] = readers?.map((reader) => reader.id) ?? [];

        if (allRecords === undefined || count === undefined || titles === undefined) {
          throw new Error("Missing query");
        }

        expect(initial.regions.get(allRecords)).toMatchObject([{ text: "0" }]);
        expect(initial.regions.get(count)).toMatchObject([{ text: "1" }]);
        expect(initial.regions.get(titles)).toMatchObject([{ text: "Project" }]);
        expect(starts).toBe(1);
        yield* Queue.offer(changes, [{ ...row, title: "Renamed" }]);
        const [renamed] = yield* pull;
        expect(renamed.regions?.get(titles)).toMatchObject([{ text: "Renamed" }]);
        expect(renamed.regions?.get(allRecords)).toBe(initial.regions.get(allRecords));
        const toggle = find(initial.regions, Widget.guards.button);
        click(toggle.action);
        const [hidden] = yield* pull;
        expect(hidden.regions?.get(titles)).toEqual([]);
        expect(stops).toBe(1);
        click(toggle.action);
        yield* Queue.offer(changes, []);
        const [shown] = yield* pull;
        expect(shown.regions?.get(count)).toMatchObject([{ text: "0" }]);
        expect(starts).toBe(2);
      }),
    ),
  );
});

it("formats calendar dates like daily dividers and rejects timestamps", async () => {
  const today = Temporal.Now.plainDateISO();

  const dates = [today, today.subtract({ days: 1 }), today.subtract({ years: 1 })].map((date) => {
    return date.toString();
  });

  const render = make(`return ${JSON.stringify(dates)}.map(date => ui.format.date(date))`);
  const result = await render();
  expect(result.get(0)).toMatchObject(
    dates.map((date) => ({ text: RecordFormat.formatGroupLabel(date) })),
  );
  const invalid = make('return ui.format.date("2026-01-01T00:00:00Z")');
  await expect(invalid()).rejects.toBeInstanceOf(CodeviewRt.ViewError);
});

it("limits button variants, stack gaps and icon names at the sandbox boundary", async () => {
  const invalid = make('return ui.button("Run", () => {}, {variant:"plain"})');
  await expect(invalid()).rejects.toBeInstanceOf(CodeviewRt.ViewError);
  const large = make('return ui.stack(["A","B"], {gap:"xl"})');
  await expect(large()).rejects.toBeInstanceOf(CodeviewRt.ViewError);
  const unknown = make('return { mount: () => ({_tag:"icon", name:"UnknownIcon"}) }');
  await expect(unknown()).rejects.toBeInstanceOf(CodeviewRt.ViewError);
});

const recordsApi: CodeviewRt.RecordApi = {
  list: () => Effect.succeed([]),
  createRecord: () => Effect.die("Unexpected create"),
  editRecord: () => Effect.die("Unexpected edit"),
};

function make(source: string, rows: Rows = [], api = recordsApi) {
  const { build, snapshot } = recorder();
  const sources: Array<(rows: Rows) => void> = [];

  const view = CodeviewRt.make(
    {
      source,
      api,
      owner: null,
      useRows: () => {
        const [read, write] = createSignal<Rows>(rows);
        sources.push(write);

        return read;
      },
      build,
    },
    () => {},
  );

  onTestFinished(view.dispose);

  return async (input?: number | { id: number; rows: Rows }) => {
    if (input === undefined) {
      await Effect.runPromise(view.start);
    } else if (Predicate.isNumber(input)) {
      await Effect.runPromise(view.click(input));
    } else {
      sources[input.id]!(input.rows);
      flush();
      await Effect.runPromise(view.rerender);
    }

    return snapshot(view.root);
  };
}

it("writes directly during setup, rendering and callbacks", async () => {
  const list = vi.fn(() => Effect.succeed([]));
  const createRecord = vi.fn(() => Effect.succeed(id("new")));
  const editRecord = vi.fn((_id: Model.RecordId, _ops: readonly UpdateOp[]) => Effect.void);

  const render = make(
    `
    const id = await api.createRecord({_tag:"note"})
    return [
      () => {
        api.editRecord(id, [{kind:"body.append",markdown:"Rendered"}])
        return id
      },
      ui.button(ui.icon.PlusIcon, async () => {
        await api.editRecord(id, [{kind:"body.append",markdown:"Clicked"}])
        await api.list({filter:[]})
      }, {variant:"outline", ariaLabel:"New task"}),
    ]
  `,
    [],
    { list, createRecord, editRecord },
  );

  const initial = await render();
  const button = find(initial, Widget.guards.button);
  expect(button).toMatchObject({
    variant: "outline",
    ariaLabel: "New task",
    content: [{ name: "PlusIcon" }],
  });
  expect(createRecord).toHaveBeenCalledTimes(1);
  expect(editRecord).toHaveBeenCalledWith("new", [{ kind: "body.append", markdown: "Rendered" }]);
  await render(button.action);
  expect(editRecord).toHaveBeenLastCalledWith("new", [
    { kind: "body.append", markdown: "Clicked" },
  ]);
  expect(list).toHaveBeenCalledTimes(1);
});

it("keeps a successful write when the script catches a later invalid edit", async () => {
  const createRecord = vi.fn(() => Effect.succeed(id("new")));

  const render = make(
    `
    const id = await api.createRecord({_tag:"note"})
    try { await api.editRecord(id, [{kind:"invalid"}]) } catch { return "caught" }
    return "unexpected"
    `,
    [],
    { ...recordsApi, createRecord },
  );

  expect(find(await render(), Widget.guards.text).text).toBe("caught");
  expect(createRecord).toHaveBeenCalledTimes(1);
});

function find<A extends Widget>(regions: Regions, guard: Predicate.Refinement<Widget, A>) {
  const item = [...regions.values()].flat().find(guard);

  if (!item) throw new Error("Missing widget");

  return item;
}
