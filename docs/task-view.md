Add this code block to a preset that filters for tasks. Keep the language set to `view`.
The first top-level `view` block runs in Code Mode with no tools. The preset still owns the filter.

```view
const groupBy = "State"
const priorities = ["urgent", "high", "mid", "low"]
const states = ["in-progress", "todo", "backlog", "done"]

function prop(record, name) {
  const entry = record.props.find(p => p.path.length === 0 && p.propId === "prop:" + name)
  return entry?.value?.val ?? null
}

function rank(record, name, order) {
  const value = prop(record, name)
  const index = order.findIndex(option => value === "option:" + name + ":" + option)
  return index < 0 ? order.length : index
}

function transform(records) {
  return records.toSorted((a, b) =>
    rank(a, "state", states) - rank(b, "state", states) ||
    rank(a, "priority", priorities) - rank(b, "priority", priorities) ||
    (a.title ?? "").localeCompare(b.title ?? "")
  )
}

function render(record) {
  return {
    Task: record.id,
    Priority: prop(record, "priority"),
    State: prop(record, "state"),
  }
}
```

`transform` receives an array of `{ id, title, props }` records. The title can be null. Each property has the shape `{ path, propId, value }`.
An empty path means top-level. A grouped assignment has `[ruleId]` as its path.
`render` returns column names and record IDs. Set `groupBy` to a rendered column name to show its values as group headings in first-seen order. Omit it for a flat table.
Use `null` for an empty cell. Remove the block to return to the editor stream.
