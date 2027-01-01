# Codeview

Put this in a preset's first top-level `view` block. Replace `journal` with the record ID of your project page. The script selects tasks by State. It requires the Done option (`option:state:done`) and a date property called Done on (`prop:done-at`). The Notes link and embedded editor share a filter for project backlinks. The picker defaults to today. Last two days includes yesterday and today. Last week includes today and the previous six days.

```view
const project = "journal"
const states = ["persistent", "in-progress", "todo", "backlog", "done"]
const priorities = ["urgent", "high", "mid", "low"]
const prioritySymbols = {
  "option:priority:urgent": "🔥",
  "option:priority:high": "🔴",
  "option:priority:mid": "🟡",
  "option:priority:low": "🔵",
}
const doneRange = ui.signal("today")
const doneOptions = [
  { value: "today", label: "Today" },
  { value: "two-days", label: "Last two days" },
  { value: "week", label: "Last week" },
  { value: "all", label: "All time" },
]
const tasksFilter = [
  { _tag: "cmp", val: ["_tag", "=", "note"] },
  { _tag: "cmp", val: [["prop", "prop:state"], "exists", true] },
  { _tag: "cmp", val: [["prop", "builtin:archived"], "=", { _tag: "bool", val: false }] },
]

function localDate(daysAgo = 0) {
  const date = new Date()
  date.setDate(date.getDate() - daysAgo)
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return date.getFullYear() + "-" + month + "-" + day
}

async function markDone(task) {
  await api.editRecord(task.id, [
    { kind: "prop.set", propId: "prop:state", value: { _tag: "enum", val: "option:state:done" } },
    { kind: "prop.set", propId: "prop:done-at", value: { _tag: "date", val: localDate() } },
  ])
}

function isDone(task) {
  return prop(task, "state") === "option:state:done"
}

const sortedTasks = ui.memo(() =>
  api.stream(tasksFilter).toSorted((a, b) =>
    rank(a, "state", states) - rank(b, "state", states) ||
    rank(a, "priority", priorities) - rank(b, "priority", priorities) ||
    (a.title ?? "").localeCompare(b.title ?? "")
  )
)

const visibleTasks = ui.memo(() => {
  const range = doneRange()
  const records = sortedTasks()
  if (range === "all") return records
  const today = localDate()
  const cutoff = localDate(range === "week" ? 6 : range === "two-days" ? 1 : 0)
  return records.filter(task => {
    if (!isDone(task)) return true
    const completed = prop(task, "done-at")
    return completed != null && completed >= cutoff && completed <= today
  })
})

function prop(record, name) {
  return record.props.find(
    p => p.path.length === 0 && p.propId === "prop:" + name
  )?.value?.val ?? null
}

function rank(record, name, order) {
  const value = prop(record, name)
  const index = order.findIndex(option => value === "option:" + name + ":" + option)
  return index < 0 ? order.length : index
}

function row(task) {
  const priority = prop(task, "priority")
  const completed = prop(task, "done-at")
  return ui.tr([
    ui.td(ui.link({ _tag: "record", id: task.id, variant: "emphasized" })),
    isDone(task)
      ? ui.td(completed && ui.format.date(completed), { align: "right", variant: "muted" })
      : ui.td(ui.button(ui.icon.ApplyIcon, () => markDone(task), {
          ariaLabel: "Mark done",
        }), { align: "right" }),
    ui.td(priority && ui.link({
      _tag: "record", id: priority, symbol: prioritySymbols[priority],
    }), { align: "right" }),
  ])
}

// A grouped State matches the filter but doesn't set the note's own State.
const groups = ui.memo(() =>
  Map.groupBy(visibleTasks(), task => prop(task, "state") ?? "")
)

function group(state) {
  const label = state ? ui.link({ _tag: "record", id: state }) : "No state"
  const rows = () => groups().get(state) ?? []
  return ui.tbody([
    ui.tr(ui.th([label, () => rows().length], { variant: "muted", colSpan: 3 })),
    ui.for(rows, row),
  ])
}

function tasks() {
  return ui.table(ui.for(() => Array.from(groups().keys()), group))
}

const filter = [
  { _tag: "cmp", val: ["_tag", "=", "note"] },
  { _tag: "cmp", val: [["link", "->", project], "exists", true] },
  { _tag: "cmp", val: [["prop", "builtin:archived"], "=", { _tag: "bool", val: false }] },
]

const latestNoteId = ui.memo(() => api.stream(filter)[0]?.id)

return ui.stack([
  ui.show(latestNoteId, ui.editor),
  ui.surface({
    content: ui.fields({
      Notes: ui.link({ _tag: "stream", filter }),
      Done: () => ui.picker({
        label: "Show completed tasks",
        value: doneRange(),
        options: doneOptions,
        onChange: doneRange.set,
      }),
    }),
  }),
  ui.show(() => groups().size > 0, tasks, "No matching tasks."),
], { gap: "lg" })
```

## How it updates

The block runs once per open pane. Return a component, an array of components, or a function. A function used as a child runs again when a signal it read changes. Pass a reader such as `rows` to `ui.for` to keep the list live. Calling `rows()` during setup passes a snapshot.

- `ui.signal(initial)` returns a reader. Use `value()`, `value.set(next)`, `value.update(previous => next)` or `value.toggle()`. Pass a signal directly as a child to display its current text. Put state that should survive filtering outside the table function.
- `ui.memo(() => …)` computes a shared value from signals and streams. Read it with `value()`. The calculation runs once when created and again when its inputs change. Only a changed result updates its readers. Changing the Done picker reuses the sorted tasks. Keep calculations synchronous. Writing to a stream you read can trigger a loop.
- `ui.for(items, row)` uses Solid's `For` to keep unchanged rows and their callbacks when items move. Pass an array or a function returning an array. The key defaults to a record's `id` or the item itself for strings and numbers. For other JSON data, use `ui.for(items, item => item.key, row)`. Keys must be unique strings or finite numbers.
- `ui.show(when, content, fallback?)` uses Solid's `Show`. Pass a value or a reader for `when`. Only the active branch mounts. A content function receives the truthy value. Use functions to defer work in either branch.
- `api.stream(filter)` reads a live array of `{ id, title, props }`. Records are newest first by note date, then creation time. Titles can be null. Each property has `{ path, propId, value }`. An empty path means top-level, and `[ruleId]` means a grouped assignment.
- Only the supplied Manotes filter array applies. Both `api.stream()` and `api.stream([])` match all records. Use a function such as `() => api.stream(filter).length` for live updates. The first read waits for the query. Readers of the same filter share a subscription until the last reader disappears.
- `ui.button(content, callback, options?)` keeps its closure inside Psychoscript. Callbacks can be async. Removing a component unregisters its callbacks and signal subscriptions.
- `ui.picker({ label, value, options, onChange })` displays one selected option. Each option has a string `value` and `label`. The callback receives the selected value. Read your signal in a function child so the picker follows changes.
- Use any named icon from `apps/web/src/components/icons.tsx` directly, such as `ui.icon.PlusIcon`. For an icon alone, pass `{ ariaLabel: "Mark done" }` to the button.
- Buttons accept `variant: "ghost"` (default), `"outline"` or `"default"` (filled). A single icon gets a square button automatically.
- `ui.format.date("2026-01-15")` uses the daily note divider format, including Today and Yesterday. Pass a calendar date in `YYYY-MM-DD` format.
- `await api.list({ filter })` reads a snapshot using the Code Mode API. `api.createRecord(init, ops)` and `api.editRecord(id, ops)` write directly to main during setup, rendering or callbacks. Each successful write persists even if a later call fails. Setup runs whenever the view opens, and reactive functions can run repeatedly.
- `ui.link({ _tag: "record", id })` links to a record. Pass `symbol` to show an emoji and keep the record name available on hover and to screen readers. `ui.editor(id)` embeds its native editor.
- Record and stream links default to `variant: "muted"`. Use `"emphasized"` for the normal text color or `"primary"` for the accent color. All three keep the surrounding font weight and underline on hover.
- `ui.link({ _tag: "stream", filter })` opens the filtered stream in the next pane. It uses the same filter expressions and display options as a Manotes stream reference. The defaults are `sort: "date"` and `view: "full"`.
- `ui.stack(children, { gap: "lg" })` arranges children vertically. Choose `sm`, `md` (default) or `lg` for 8, 16 or 24 pixels at the default font size. An absent child leaves no gap.
- `ui.surface({ header, content })` and `ui.fields({ label: content })` accept nested components.
- `ui.table`, `ui.thead`, `ui.tbody` and `ui.tr` take a child or array of children. The script constructs the rows and chooses the group labels and order.
- Table cells and field values truncate long text with an ellipsis. Hover to read the full text. Use `ui.td(content, { variant: "muted" })` for secondary text at the same size.
- `ui.th(content, options)` and `ui.td(content, options)` accept a positive integer `colSpan` and an `align` value of `"left"`, `"center"` or `"right"`. A header with `variant: "muted"` labels its row group. Use `null` for an empty cell.

This replaces the previous `transform`, `render` and `groupBy` convention. Switching presets, editing the script or closing the pane resets local state. Native editor changes save to the graph.
