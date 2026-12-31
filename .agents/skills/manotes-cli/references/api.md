# Manotes script API

The sandbox provides `api`. Run plain JavaScript with top-level `await`.
These TypeScript declarations describe the values crossing the sandbox boundary.

- For queries see `ListOpts`, `Filter` and `Cmp`. Rule and link targets use `TargetFilter`.
- For results see `ListItem` and `PropGroups`. You can list client records, but `CreateInit` has no client variant.
- For writes see `CreateInit`, `CreateOp` and `UpdateOp`. Match setting operations to the record kind.
  Only link definitions accept `prop_targets`. An enum option gets its parent at creation.

```ts
interface Api {
  list(options?: ListOpts | null): Promise<readonly ListItem[]>;
  listProps(): Promise<readonly PropDef[]>; // Available definitions, including built-ins.
  showList(format: ListFormat, items: readonly ListItem[]): Promise<void>;
  recordRef(id: RecordId): string;
  streamRef(options: { filter: Filter; sort?: "date" | "updated"; view?: "full" | "snippets" }): string;
  downloadFile(id: RecordId, path: string): Promise<void>;
  createRecord(init: CreateInit, ops?: readonly CreateOp[]): Promise<RecordId>;
  editRecord(id: RecordId, ops: readonly UpdateOp[]): Promise<void>;
}

type RecordId = string; // Non-empty, without the .md suffix.
type RecordTag = "note" | "file" | "prop" | "owned" | "rule" | "preset" | "client";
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
  | ["title", "=", string] // Exact, case-sensitive title.
  | ["title", "contains", string] // Literal substring, ignores ASCII case.
  | ["body", "contains", string] // Literal text, including titles.
  | ["prop_type", "=", PropType]
  | ["owned_type", "=", "enum_option"]
  | ["owned_parent", "=", RecordId]
  | [LinkTarget, "exists", true] // -> links to ID; <- is linked from ID.
  | [PropTarget, "=", PropValue] // Uses the definition's default when unset.
  | [PropTarget, "exists", boolean] // Explicit assignments; defaults do not count.
  | [PropTarget, "violation", boolean] // True for invalid assignments. Unset matches false. Unavailable definitions match neither.
  | [RuleTarget, "violation", true] // Rule applies and a required property is unset at its storage path.
  | ["rules", "violation", true] // Violates any unarchived rule.
  | ["props", "violation", true]; // Invalid saved value for any unarchived property or built-in.

type FilterExpr =
  | { _tag: "cmp"; val: Cmp }
  | { _tag: "not"; val: FilterExpr }
  | { _tag: "and" | "or"; val: readonly FilterExpr[] };

type Filter = readonly FilterExpr[]; // Root is AND. [] matches everything.

type TargetFilterExpr =
  | { _tag: "not"; val: TargetFilterExpr }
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
  | { _tag: "file" }
  | { _tag: "client" }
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
  | { _tag: "file"; upload: string } // Name supplied with --file name=path.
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
```
