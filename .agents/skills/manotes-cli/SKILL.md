---
name: manotes-cli
description: Query, display, create, and edit Manotes records through sandboxed JavaScript over the encrypted relay.
---

# Manotes CLI

Saved graphs live in `~/.config/manotes/config.json` (respecting `XDG_CONFIG_HOME`). Save a graph from a client record in Manotes with `manotes add <name> --url <relay-url> --key <key>`.
Always pass `--graph <name>` (`-g <name>`). Run plain JavaScript with top-level `await` using `manotes execute --graph <name> script.js` or stdin:

```sh
manotes execute --graph manotes <<'JS'
await api.showList("short", await api.list({ limit: 10 }));
JS
```

A connected Manotes device runs the script in a sandbox and returns the encrypted output. Scripts cannot import modules or access the filesystem, network, or Node globals.
Each run sees the latest main snapshot plus this client's unmerged edits. A successful run saves all its writes together on the client's branch for review. A failed run leaves earlier work intact. Describe successful edits as pending review until merged into main.
The following TypeScript describes the API; scripts themselves must be JavaScript.

## API

```ts
type RecordId = string; // Non-empty, without the .md suffix.
type RecordTag = "note" | "prop" | "owned" | "rule" | "preset";
type PropType = "text" | "number" | "bool" | "date" | "enum" | "link";

type PropValue =
  | { _tag: "text"; val: string }
  | { _tag: "number"; val: number } // Finite.
  | { _tag: "bool"; val: boolean }
  | { _tag: "date"; val: string } // Valid YYYY-MM-DD calendar date.
  | { _tag: "enum"; val: RecordId }
  | { _tag: "link"; val: RecordId };

type PropTarget = ["prop", RecordId];
type RuleTarget = ["rule", RecordId];
type LinkTarget = ["link", "->" | "<-", RecordId];

type Cmp =
  | ["id", "=", RecordId]
  | ["_tag", "=", RecordTag] // "note" includes ordinary notes and pages.
  | ["title", "exists", boolean] // Pages have a title; ordinary notes do not.
  | ["body", "contains", string] // Literal text, including titles.
  | ["prop_type", "=", PropType]
  | ["owned_type", "=", "enum_option"]
  | ["owned_parent", "=", RecordId]
  | [LinkTarget, "exists", true] // -> links to ID; <- is linked from ID.
  | [PropTarget, "=", PropValue] // Uses the definition's default when unset.
  | [PropTarget, "exists", boolean] // Explicit assignments; defaults do not count.
  | [PropTarget, "violation", boolean] // true: invalid saved value; false: no saved-value violation.
  | [RuleTarget, "violation", true] // Rule applies and a required property is unset at its storage path.
  | ["rules", "violation", true] // Violates any unarchived rule.
  | ["props", "violation", true]; // Invalid saved value for any unarchived property or built-in.

type FilterExpr =
  | { _tag: "cmp"; val: Cmp }
  | { _tag: "and" | "or"; val: readonly FilterExpr[] };

type Filter = readonly FilterExpr[]; // Root is AND. [] matches everything.

type TargetFilterExpr =
  | { _tag: "cmp"; val: Exclude<Cmp, [PropTarget, "violation", boolean] | [RuleTarget, "violation", true] | ["rules" | "props", "violation", true]> }
  | { _tag: "and" | "or"; val: readonly TargetFilterExpr[] };

type TargetFilter = readonly TargetFilterExpr[];
type RuleExpectation = { _tag: "required" | "optional" };
type RuleStorage = { _tag: "top" | "group" };

type PropDef = { id: RecordId; title: string | null } & (
  | { prop_type: "text"; prop_default: { _tag: "text"; val: string } | null }
  | { prop_type: "number"; prop_default: { _tag: "number"; val: number } | null }
  | { prop_type: "bool"; prop_default: { _tag: "bool"; val: boolean } | null }
  | { prop_type: "date"; prop_default: { _tag: "date"; val: string } | null }
  | { prop_type: "enum"; prop_default: { _tag: "enum"; val: RecordId } | null }
  | {
      prop_type: "link";
      prop_default: { _tag: "link"; val: RecordId } | null;
      prop_targets: TargetFilter | null;
    }
);

type ValueState =
  | { _tag: "Unset" }
  | { _tag: "Valid"; value: PropValue }
  | { _tag: "Invalid"; value?: PropValue };

type Value = { state: ValueState; label: string | null };

type PropEntry = {
  propId: RecordId;
  label: string;
  def: PropDef | null;
  expectation: RuleExpectation | null;
  value: Value;
};

type PropGroups = {
  top: readonly PropEntry[];
  groups: readonly {
    ruleId: RecordId;
    label: string;
    status: "Matching" | "Unmatched" | "Unavailable";
    props: readonly PropEntry[];
  }[];
};

type ListOpts = {
  filter?: Filter; // Default []. Includes all record kinds and archived records.
  sort?: "date" | "updated"; // Default "date", descending.
  limit?: number; // Positive integer; omitted means all matches. Applied after sorting.
};

type CommonItem = {
  id: RecordId;
  title: string | null;
  text: string; // Plain text, including the title.
  date: string; // Logical assigned date, YYYY-MM-DD.
  createdAt: string; // Creation time, ISO 8601 UTC.
  updatedAt: string; // Last update, ISO 8601 UTC.
  markdown: string; // Complete Markdown body, without exported frontmatter.
  snippets: readonly string[]; // Leading Markdown snippet, or []. Not search matches.
  props: PropGroups; // Saved assignments and expected properties, including unset ones.
};

type ListItem = CommonItem & (
  | { _tag: "note" }
  | {
      _tag: "prop";
      prop_type: PropType | null;
      prop_default: Value;
      prop_targets: TargetFilter | null;
    }
  | { _tag: "owned"; owned_type: "enum_option" | null; owned_parent: RecordId | null }
  | {
      _tag: "rule";
      rule_storage: RuleStorage | null;
      rule_targets: TargetFilter | null;
      rule_expects: Readonly<Record<RecordId, RuleExpectation>>;
    }
  | {
      _tag: "preset";
      preset_filter: Filter | null;
      preset_default: boolean;
    }
);

type ListFormat =
  | "oneline" // Title, ID, assigned ISO date. Missing title prints "Untitled".
  | "short" // Header, Markdown snippets, then grouped props.
  | "full"; // Header, complete Markdown body, kind-specific settings, then grouped props.

type CreateInit =
  | { _tag: "note"; id?: RecordId }
  | { _tag: "preset"; id?: RecordId; preset_filter: Filter; preset_default?: boolean }
  | { _tag: "prop"; id?: RecordId; prop_type: "text"; prop_default?: { _tag: "text"; val: string } }
  | { _tag: "prop"; id?: RecordId; prop_type: "number"; prop_default?: { _tag: "number"; val: number } }
  | { _tag: "prop"; id?: RecordId; prop_type: "bool"; prop_default?: { _tag: "bool"; val: boolean } }
  | { _tag: "prop"; id?: RecordId; prop_type: "date"; prop_default?: { _tag: "date"; val: string } }
  | { _tag: "prop"; id?: RecordId; prop_type: "enum"; prop_default?: { _tag: "enum"; val: RecordId } }
  | {
      _tag: "prop";
      id?: RecordId;
      prop_type: "link";
      prop_default?: { _tag: "link"; val: RecordId };
      prop_targets?: TargetFilter;
    }
  | {
      _tag: "rule";
      id?: RecordId;
      rule_targets: TargetFilter;
      rule_storage?: RuleStorage;
      rule_expects?: Readonly<Record<RecordId, RuleExpectation>>;
    }
  | { _tag: "owned"; id?: RecordId; owned_type: "enum_option"; owned_parent: RecordId };

type UpdateOp =
  | { kind: "body.replace"; text: string; with: string; occurrence?: number | "all" }
  | { kind: "body.append"; markdown: string }
  | { kind: "prop.set"; propId: RecordId; ruleId?: RecordId; value: PropValue }
  | { kind: "prop.clear"; propId: RecordId; ruleId?: RecordId }
  | { kind: "preset_filter.set"; value: Filter }
  | { kind: "preset_default.set"; value: boolean }
  | { kind: "prop_type.set"; value: PropType }
  | { kind: "prop_default.set"; value: PropValue }
  | { kind: "prop_default.clear" }
  | { kind: "prop_targets.set"; value: TargetFilter }
  | { kind: "prop_targets.clear" }
  | { kind: "rule_storage.set"; value: RuleStorage }
  | { kind: "rule_targets.set"; value: TargetFilter }
  | { kind: "rule_expects.set"; propId: RecordId; value: RuleExpectation }
  | { kind: "rule_expects.clear"; propId: RecordId };

type CreateOp = Extract<UpdateOp, { kind: "body.append" | "prop.set" }>;

interface Api {
  list(options?: ListOpts): Promise<readonly ListItem[]>;
  listProps(): Promise<readonly PropDef[]>; // Available definitions, including built-ins.
  showList(format: ListFormat, items: readonly ListItem[]): Promise<void>;
  createRecord(init: CreateInit, ops: readonly CreateOp[]): Promise<RecordId>;
  editRecord(id: RecordId, ops: readonly UpdateOp[]): Promise<void>;
}
```

Use `showList` for formatted bodies and props. `full` also shows the kind-specific settings
defined in `ListItem` above. Use `text(records)` for the structured fields.
Avoid mixing `showList` with `text()` or `console.log()` in the same script;
their output can appear out of order.

## Query examples

Property `violation` filters use `true` for invalid saved assignments and `false`
for no saved-value violation. Unset properties match `false`; unavailable definitions
match neither. `TargetFilter` rejects both values at every nesting level.

```js
// Ten newest ordinary notes, including archived ones.
const recent = await api.list({
  filter: [
    { _tag: "cmp", val: ["_tag", "=", "note"] },
    { _tag: "cmp", val: ["title", "exists", false] },
  ],
  sort: "date",
  limit: 10,
});
await api.showList("short", recent);
```

```js
// Text AND outgoing link AND unarchived. IDs do not include .md.
const matches = await api.list({
  filter: [
    { _tag: "cmp", val: ["_tag", "=", "note"] },
    { _tag: "cmp", val: ["body", "contains", "literal text"] },
    { _tag: "cmp", val: [["link", "->", "project-id"], "exists", true] },
    {
      _tag: "cmp",
      val: [["prop", "builtin:archived"], "=", { _tag: "bool", val: false }],
    },
  ],
  limit: 3,
});
await api.showList("short", matches);
```

```js
// Nested alternatives: a dated record OR a page containing a phrase.
const alternatives = await api.list({
  filter: [{
    _tag: "or",
    val: [
      { _tag: "cmp", val: [["prop", "builtin:date"], "=", { _tag: "date", val: "2026-11-08" }] },
      { _tag: "and", val: [
        { _tag: "cmp", val: ["title", "exists", true] },
        { _tag: "cmp", val: ["body", "contains", "draft"] },
      ] },
    ],
  }],
});
await api.showList("oneline", alternatives);
```

```js
// Additional JS selection runs before the result limit.
const candidates = await api.list({
  filter: [{ _tag: "cmp", val: [["link", "->", "project-id"], "exists", true] }],
});
const selected = candidates
  .filter(record => record.date >= "2026-11-01" && record.date < "2026-12-01")
  .slice(0, 5);
await api.showList("full", selected);

// Custom output.
console.log(selected.map(record => `${record.id}\t${record.date}`).join("\n"));
```

## Read properties and rules

```js
// Discover property IDs, types, defaults and link filters.
text(await api.listProps());
```

```js
// Inspect saved and expected properties on one record.
const records = await api.list({
  filter: [{ _tag: "cmp", val: ["id", "=", "record-id"] }],
});
await api.showList("full", records);
```

```js
// Inspect rule filters, storage and property expectations.
const rules = await api.list({
  filter: [{ _tag: "cmp", val: ["_tag", "=", "rule"] }],
});
await api.showList("full", rules);
```

```js
// Discover options for an enum property. Use IDs returned by listProps().
const options = await api.list({
  filter: [
    { _tag: "cmp", val: ["owned_type", "=", "enum_option"] },
    { _tag: "cmp", val: ["owned_parent", "=", "status-property-id"] },
  ],
});
text(options);
```

For link choices, pass the definition's `prop_targets` to `list({ filter })`.
A null target filter means any record. Assigned values keep their saved form;
`value.state` reports validity and `value.label` supplies the displayed value.
Required expectations can appear with `Unset` values. Empty rule groups are omitted.
Text output includes prop, rule and referenced-record IDs in brackets. Group warnings
show rules that no longer apply or are unavailable. Prop rows mark required unset values,
unexpected assignments and unavailable defs. Text values use quotes and escaped newlines;
invalid values are marked and keep any available contents. Full settings show target
filters as exact API JSON, or `all records` for an empty filter.

## Create and edit examples

Notes capture thoughts, ideas, and experiences. Pages are notes with an H1 heading representing an entity.
Default to an ordinary note without an H1 for capture. Use an H1 when creating a page.

```js
// Create with a generated ID. Date defaults to today.
const id = await api.createRecord({ _tag: "note" }, [
  { kind: "body.append", markdown: "First paragraph." },
  { kind: "prop.set", propId: "builtin:date", value: { _tag: "date", val: "2026-11-08" } },
  { kind: "prop.set", propId: "builtin:archived", value: { _tag: "bool", val: false } },
]);
await api.editRecord(id, [
  { kind: "body.replace", text: "First", with: "Updated" },
  { kind: "body.append", markdown: "\n## Next steps\n\n- Review the plan." },
]);
```

```js
// Create a prop def, an enum option, a rule, and a preset, then edit settings.
const statusId = await api.createRecord(
  { _tag: "prop", prop_type: "enum" },
  [{ kind: "body.append", markdown: "# Status" }],
);
const doneId = await api.createRecord(
  { _tag: "owned", owned_type: "enum_option", owned_parent: statusId },
  [{ kind: "body.append", markdown: "# Done" }],
);
await api.editRecord(statusId, [
  { kind: "prop_default.set", value: { _tag: "enum", val: doneId } },
]);
const ruleId = await api.createRecord(
  {
    _tag: "rule",
    rule_targets: [{ _tag: "cmp", val: ["_tag", "=", "note"] }],
    rule_storage: { _tag: "group" },
    rule_expects: { [statusId]: { _tag: "required" } },
  },
  [{ kind: "body.append", markdown: "# Note rule" }],
);
const presetId = await api.createRecord(
  {
    _tag: "preset",
    preset_filter: [{ _tag: "cmp", val: ["_tag", "=", "note"] }],
    preset_default: true,
  },
  [{ kind: "body.append", markdown: "# All notes" }],
);
await api.editRecord(presetId, [{ kind: "preset_default.set", value: false }]);
```

```js
// Inspect matches before running a batch edit.
const records = await api.list({
  filter: [{ _tag: "cmp", val: ["id", "=", "record-id"] }],
});
for (const record of records) {
  await api.editRecord(record.id, [
    { kind: "body.replace", text: "TODO", with: "DONE", occurrence: "all" },
  ]);
}
```

Body replacements match literal Markdown. Omit `occurrence` for exactly one match,
use a zero-based index for one occurrence, or `"all"` for all. Use `with: ""` to delete text.
Edits run in order. Each awaited create/edit call saves independently; earlier calls survive a later failure.
Creation accepts an unused explicit `id` or omits `id` to generate one. IDs starting with `builtin:` are reserved.
Kind-specific edit ops (`preset_*`, `prop_*`, `rule_*`) require a matching record `_tag` (and `prop_type: "link"` for `prop_targets.*`).

## Set and clear props

Use `listProps()` to discover prop IDs and types. Use `list()` to inspect a record's
`props.top` and `props.groups`; grouped entries include their owning `ruleId`.
Omit `ruleId` for a top-level assignment, or supply it to edit one rule group.
Use enum option and link target IDs discovered with the query examples above.

```js
await api.editRecord("record-id", [
  {
    kind: "prop.set",
    propId: "status-prop-id",
    ruleId: "task-rule-id",
    value: { _tag: "enum", val: "done-option-id" },
  },
  { kind: "prop.clear", propId: "builtin:archived" },
]);

await api.showList("full", await api.list({
  filter: [{ _tag: "cmp", val: ["id", "=", "record-id"] }],
}));
```

Values use the tagged `PropValue` format. Their shape is checked, but assignments
can use unavailable defs/rules, a different value type, or targets outside the
def's choices. Read the record again to inspect validity and rule expectations.
Clearing removes the saved assignment; property equality filters can then use the
def's default. Creation accepts `prop.set`, but not `prop.clear`.
Prop operations run in their given order. A requested attr/prop batch produces an update
even if its final values are unchanged, and can change `updatedAt`.
`prop.set` and `prop.clear` edit assignments; use `prop_type.set`, `prop_default.*`,
`prop_targets.*`, `rule_*`, and `preset_*` ops to edit definitions, rules, and presets.

## URLs

`manotes url --graph <name> [record-id] [--open]` prints (or opens) the web URL for a graph or record.
