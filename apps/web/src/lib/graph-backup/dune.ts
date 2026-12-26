import { Array, Effect, Equal, Match, Record, Schema, Struct } from "effect";
import * as Y from "yjs";
import { AttrsSchema } from "@manotes/shared/attrs.schema";
import { Attrs } from "@manotes/shared/attrs.service";
import { BuiltinAttrs } from "@manotes/shared/builtin-attrs";
import { GraphBackupSchema } from "@manotes/shared/graph-backup/schema";
import { TemporalSchema } from "@manotes/shared/temporal.schema";
import { GraphBackupSand } from "./sand";

// Dune and early Dust both wrote v2. Only Dune tagged each event.
const Event = Schema.Struct({
  ...GraphBackupSchema.Record.fields,
  type: Schema.optionalKey(GraphBackupSand.EventType),
});

type Event = typeof Event.Type;

export const Bundle = Schema.Struct({
  ...GraphBackupSchema.EventBundle.fields,
  events: Schema.Array(Event),
});

export const convert = Effect.fn("GraphBackupDune.convert")(function* (backup: typeof Bundle.Type) {
  if (backup.events.every((event) => event.type === undefined)) return backup;

  const replacements = new Map<string, Uint8Array>();
  const records = Array.groupBy(backup.events, (event) => event.recordId);

  for (const events of Record.values(records)) {
    yield* convertRecord(events, replacements);
  }

  const events = Array.map(backup.events, (event) => ({
    ...Struct.omit(event, ["type"]),
    payload: replacements.get(event.id) ?? event.payload,
  }));

  return { ...backup, events };
}, Effect.provide(Attrs.Service.layer));

const makeDoc = Effect.acquireRelease(
  Effect.sync(() => new Y.Doc()),
  (doc) => Effect.sync(() => doc.destroy()),
);

const convertRecord = Effect.fnUntraced(function* (
  events: Array.NonEmptyReadonlyArray<Event>,
  replacements: Map<string, Uint8Array>,
) {
  // Dune edits know nothing about our filter patches. Replay the originals separately
  // so a later filter change or deletion always wins over a converted value.
  const source = yield* makeDoc;
  const target = yield* makeDoc;
  const patches: Uint8Array[] = [];
  target.on("update", (update, origin) => {
    if (origin === convertFilters) patches.push(update);
  });

  yield* Effect.try(() => {
    for (const event of events) {
      if (event.type === "date") continue;
      Y.applyUpdate(source, event.payload);
      Y.applyUpdate(target, event.payload);
      target.transact(() => convertFilters(source, target), convertFilters);

      if (patches.length > 0) {
        replacements.set(event.id, Y.mergeUpdates([event.payload, ...patches.splice(0)]));
      }
    }
  });

  // Bind dates to the record's own props map, even if Dune created it after the first date.
  const attrs = yield* Attrs.Service;
  source.on("update", (update) => patches.push(update));

  for (const event of events) {
    if (event.type !== "date") continue;
    const { date } = yield* Effect.try(() => GraphBackupSand.decodeDate(event.payload));

    yield* attrs.setProp({
      doc: source,
      recordId: event.recordId,
      propId: BuiltinAttrs.dateId,
      value: AttrsSchema.PropVal.cases.date.make({ val: date }),
    });
    replacements.set(event.id, Y.mergeUpdates(patches.splice(0)));
  }
}, Effect.scoped);

const DateComparison = Schema.Tuple([
  Schema.Literal("date"),
  Schema.Literal("="),
  TemporalSchema.PlainDateString,
]);

const Expression = AttrsSchema.filterExpr(
  Schema.Union([DateComparison, ...AttrsSchema.FilterCmp.members]),
);

type Expression = typeof Expression.Type;

const Filter = Schema.Array(Expression);

const decodeFilter = Schema.decodeUnknownSync(Schema.UndefinedOr(Filter));

// Dune histories can contain Sand stream references from before the filter was edited.
const StreamFilter = Schema.Union([Filter, GraphBackupSand.Filter]);

const decodeStreamFilter = Schema.decodeUnknownSync(Schema.UndefinedOr(StreamFilter));

type StreamReference = Y.XmlElement<{ filter: typeof StreamFilter.Encoded }>;

function convertExpression(expression: Expression): AttrsSchema.FilterExpr {
  return Match.value(expression).pipe(
    Match.tagsExhaustive({
      and: (expr) => {
        return AttrsSchema.makeFilterExpr.and({ val: Array.map(expr.val, convertExpression) });
      },
      or: (expr) => AttrsSchema.makeFilterExpr.or({ val: Array.map(expr.val, convertExpression) }),
      cmp: (expr) => {
        if (expr.val[0] !== "date") return AttrsSchema.makeFilterExpr.cmp({ val: expr.val });
        const date = AttrsSchema.PropVal.cases.date.make({ val: expr.val[2] });

        return AttrsSchema.makeFilterExpr.cmp({ val: [["prop", BuiltinAttrs.dateId], "=", date] });
      },
    }),
  );
}

function convertFilter(value: readonly Expression[] | undefined) {
  if (value === undefined) return undefined;

  return Array.map(value, convertExpression);
}

function streamRefs(doc: Y.Doc) {
  const nodes = doc.getXmlFragment("prosemirror").createTreeWalker(() => true);
  const refs: StreamReference[] = [];

  for (const node of nodes) {
    if (!(node instanceof Y.XmlElement) || node.nodeName !== "streamRef") continue;
    // SAFETY: y-prosemirror stores validated JSON filters as XML attributes.
    refs.push(node as StreamReference);
  }

  return refs;
}

function convertStreamFilter(reference: StreamReference) {
  const filter = decodeStreamFilter(reference.getAttribute("filter"));

  if (filter !== undefined && "type" in filter) return GraphBackupSand.convertFilter(filter);

  return convertFilter(filter);
}

function convertFilters(source: Y.Doc, target: Y.Doc) {
  const attrs = target.getMap("attrs");

  for (const key of ["preset_filter", "rule_targets", "prop_targets"]) {
    const filter = convertFilter(decodeFilter(source.getMap("attrs").get(key)));

    if (Equal.equals(filter, attrs.get(key))) continue;

    if (filter === undefined) attrs.delete(key);
    else attrs.set(key, filter);
  }

  // Conversion only changes attributes, so the two trees have identical node order.
  for (const [before, after] of Array.zip(streamRefs(source), streamRefs(target))) {
    const filter = convertStreamFilter(before);

    if (Equal.equals(filter, after.getAttribute("filter"))) continue;

    if (filter === undefined) after.removeAttribute("filter");
    else after.setAttribute("filter", filter);
  }
}

export * as GraphBackupDune from "./dune";
