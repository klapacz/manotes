---
name: manotes-cli
description: Find and edit Manotes records, create notes and pages, upload and download files, manage properties, enum options, rules and presets, and get web URLs.
---

# Manotes CLI

Notes, pages, files, property definitions, enum options, rules and presets are all records.
Use `api.createRecord` to add them and `api.editRecord` to change them.

| Task | Operation |
| --- | --- |
| Find records or inspect their settings | `list`, then `showList("full", records)` |
| Find property IDs, types and defaults | `text(await api.listProps())` |
| Create a note or page | `_tag: "note"` with `body.append`. An H1 makes it a page. |
| Upload a file | Pass `--file name=path` and call `api.createRecord({ _tag: "file", upload: "name" })`. |
| Download a file | `await api.downloadFile(id, "./take.wav")` |
| Change Markdown | `body.replace` or `body.append` |
| Set or clear a value on a record | `prop.set` or `prop.clear` |
| Define a property | `_tag: "prop"` with `prop_type`. Edit with `prop_type.set`, `prop_default.*` or `prop_targets.*`. |
| Add an enum option | `_tag: "owned"`, `owned_type: "enum_option"`, `owned_parent: enumPropertyId`. Rename via its heading. |
| Specify which records expect a property | `_tag: "rule"` with `rule_targets` and `rule_expects`. Edit with `rule_*` operations. |
| Save a filter | `_tag: "preset"` with `preset_filter`. Edit with `preset_filter.set` or `preset_default.set`. |
| Get a web link | `manotes url --graph <name> [record-id] [--open]` |

Before saying a task is unsupported, check `CreateInit` and `UpdateOp` in the [full API reference](references/api.md).
Write plain JavaScript with top-level `await`. Types are for reference only.

```ts
interface Api {
  list(options?: ListOpts | null): Promise<readonly ListItem[]>;
  listProps(): Promise<readonly PropDef[]>;
  showList(format: ListFormat, items: readonly ListItem[]): Promise<void>;
  recordRef(id: RecordId): string;
  streamRef(options: { filter: Filter; sort?: "date" | "updated"; view?: "full" | "snippets" }): string;
  downloadFile(id: RecordId, path: string): Promise<void>;
  createRecord(init: CreateInit, ops?: readonly CreateOp[]): Promise<RecordId>;
  editRecord(id: RecordId, ops: readonly UpdateOp[]): Promise<void>;
}
```

## Run a script

Always pass the saved graph name with `--graph` or `-g`. Use `manotes execute --graph <name> script.js` or stdin.
For a new connection, see `manotes add --help` and use the client record in Manotes. Keep the key private.
A connected device runs the script over the encrypted relay. The sandbox has no imports, direct filesystem access, network or Node globals.

```sh
manotes execute --graph manotes <<'JS'
await api.showList("short", await api.list({ limit: 10 }));
JS
```

By default, `--target client` sees main plus this client's unmerged edits. Use
`manotes execute --graph <name> --target main` to read only merged data. Main rejects writes.
Each read sees the current main state, so a merge can become visible between calls.

On the client branch, await related writes in one script.
Only edit records you can read. New Markdown links and link property values must point to records you can already read.
Each createRecord or editRecord call must leave the record within Access. For pages-only access, include the H1 in createRecord.
Await every write. If createRecord or editRecord fails or is interrupted, Manotes discards the entire run, even inside try/catch. Manotes checks all changed records again before saving.
Success saves them together on the client branch. In your reply, say the changes are **pending in Review** until merged.
An uncaught script error discards every write from that run. Earlier successful runs remain.
After a timeout or disconnect, check the records before retrying. The script may have succeeded.
`list()` shows the combined state. It cannot tell you which script created a record or whether it has been merged.

## Files

On the client branch, repeat `--file` with a distinct name for each nonempty file. Only uploads used by `createRecord` are saved.

```sh
manotes execute --graph manotes --file vocals=./take.wav --file mix=./mix.mp3 <<'JS'
const vocals = await api.createRecord({ _tag: "file", upload: "vocals" });
const mix = await api.createRecord({ _tag: "file", upload: "mix" });
text({ vocals, mix });
JS
```

Manotes generates the ID. `take.wav` starts with the heading `# take` and text property `builtin:ext` set to `wav`.
You can edit the body and properties or link the same file from several notes. Upload a new record for different bytes.

Download by record ID on either target. To find a file by title, check for duplicates first.

```js
const files = await api.list({
  filter: [
    { _tag: "cmp", val: ["_tag", "=", "file"] },
    { _tag: "cmp", val: ["title", "=", "take"] },
  ],
});
if (files.length !== 1) throw new Error("Expected one file titled take");
await api.downloadFile(files[0].id, "./vocals.wav");
```

After the script succeeds, the CLI writes each download to the supplied path, overwriting existing files.
Relative paths start in the CLI's working directory. Choose the destination locally to avoid overwriting paths supplied by record text.
Large transfers can disconnect the relay. Check for pending edits before retrying.

## Find records

`list()` includes every kind and archived records. Sort by assigned date (default) or `"updated"`, newest first.
Apply any additional JavaScript filtering before slicing the results. A query `limit` cuts off candidates first.

```js
const records = await api.list({
  filter: [
    { _tag: "cmp", val: ["_tag", "=", "note"] },
    { _tag: "cmp", val: ["body", "contains", "garden"] },
    { _tag: "cmp", val: [["prop", "builtin:archived"], "=", { _tag: "bool", val: false }] },
  ],
});
await api.showList("full", records);
```

The filter array means AND. Nest `{ _tag: "or", val: [expr1, expr2] }` or `"and"` for alternatives and groups.
Use `{ _tag: "not", val: expr }` to exclude matches of one comparison or group. Negating a title search includes untitled records.
Use `["title", "=", "Kind"]` for an exact, case-sensitive title or `["title", "contains", "kin"]` for a literal substring. Like body search, `contains` ignores ASCII case.
For notes, `["title", "exists", true]` selects pages and `false` selects ordinary notes.
Check for duplicate titles before editing. Use `["id", "=", id]` for one record.
For links, `[["link", "->", id], "exists", true]` finds records linking to that ID. Reverse with `"<-"`.
Use `showList` only with records returned by `api.list()`. Choose `"oneline"`, `"short"` or `"full"`.
For property definitions use `text(await api.listProps())`. Mixing output methods can reorder output.

## Edit notes and assignments

Use `api.recordRef(id)` and `api.streamRef({ filter })` directly in Markdown strings.
Both return escaped Markdown synchronously using `manotes://record/` and `manotes://stream/` links. Streams default to `date` sort and `full` view.
Capture an ordinary note without an H1. Use `# Title` for a page. Dates default to today.

```js
const id = await api.createRecord({ _tag: "note" }, [
  { kind: "body.append", markdown: "Plant basil." },
  { kind: "prop.set", propId: "builtin:date", value: { _tag: "date", val: "2026-05-10" } },
]);
await api.editRecord(id, [{ kind: "body.replace", text: "basil", with: "thyme" }]);
```

Creation accepts only `body.append` and `prop.set`. Omit `id` to generate one. The `builtin:` prefix is reserved.
Replace literal Markdown in the body. Omit `occurrence` for exactly one match, use a zero-based index or `"all"`.
Use `with: ""` to delete matched text.

Check the record's `props.top` and `props.groups` before editing.
For a group, include its `ruleId` on both set and clear. Omit it for top-level values.

```js
await api.editRecord(recordId, [
  { kind: "prop.set", propId, ruleId, value: { _tag: "enum", val: optionId } },
  { kind: "prop.clear", propId: "builtin:archived" },
]);
```

Match the value tag to the definition. Use finite numbers, booleans, text, calendar dates (`YYYY-MM-DD`),
enum option IDs or linked record IDs. For link choices use the definition's `prop_targets` filter, or all records if null.
Re-read after writing. Check `value.state._tag` for `Valid`, `Invalid` or `Unset`. A well-formed assignment can still be invalid.
Property equality uses the default when unset. `exists` checks only saved assignments.

## Add an enum option, property and rule

Inspect existing definitions, options and rules first. Reuse matching IDs to avoid duplicates.
Find an enum's options with `{ _tag: "cmp", val: ["owned_parent", "=", enumPropertyId] }`.

For an existing Category enum, add a Book option and offer an Author field on Book notes.
This example assumes the option, field and rule are new.

```js
const categories = (await api.listProps()).filter(p => p.title === "Category" && p.prop_type === "enum");
if (categories.length !== 1) throw new Error("Expected one Category enum");
const categoryId = categories[0].id;
const bookId = await api.createRecord(
  { _tag: "owned", owned_type: "enum_option", owned_parent: categoryId },
  [{ kind: "body.append", markdown: "# Book" }],
);
const authorId = await api.createRecord(
  { _tag: "prop", prop_type: "text" },
  [{ kind: "body.append", markdown: "# Author" }],
);
await api.createRecord({
  _tag: "rule",
  rule_targets: [
    { _tag: "cmp", val: ["_tag", "=", "note"] },
    { _tag: "cmp", val: [["prop", categoryId], "=", { _tag: "enum", val: bookId }] },
  ],
  rule_storage: { _tag: "top" },
  rule_expects: { [authorId]: { _tag: "optional" } },
}, [{ kind: "body.append", markdown: "# Books" }]);
```

`rule_expects` maps property IDs to `optional` or `required` expectations. Use `group` storage for a separate rule group.
Rule and link targets use `TargetFilter`, which excludes `violation` comparisons at every depth.
