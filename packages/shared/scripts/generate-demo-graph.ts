/**
 * Generates a Manotes backup file (`.manotes.json`) for a prepared demo
 * graph. Import the output via the app's import route to get a fresh demo graph.
 *
 * Usage: tsx scripts/generate-demo-graph.ts <output-path>
 */
import { RecordSchema } from "@manotes/shared/record.schema";
import { AttrsSchema } from "@manotes/shared/attrs.schema";
import { Attrs } from "@manotes/shared/attrs.service";
import { BuiltinAttrs } from "@manotes/shared/builtin-attrs";
import { StreamSettings } from "@manotes/shared/record/stream-settings";
import { writeFileSync } from "node:fs";
import { DateTime, Effect, Predicate, Record } from "effect";
import { nanoid } from "nanoid";
import { prosemirrorJSONToYDoc } from "y-prosemirror";
import * as Y from "yjs";
import { GraphBackup } from "@manotes/shared/graph-backup/service";
import { GraphBackupSchema } from "@manotes/shared/graph-backup/schema";
import { RECORD_SCHEMA } from "@manotes/shared/prosemirror/app-schema";
import { PROSEMIRROR_XML_FRAGMENT_KEY } from "@manotes/shared/prosemirror/yjs";
import { toLocalDateString } from "@manotes/shared/temporal/utils";
import { ENTRIES, PAGES, SOURCE_GRAPH_DISPLAY_NAME } from "./demo-content";
import type { Block, Inline } from "./demo-content";

const pageIds = Record.map(PAGES, () => RecordSchema.Id.make(nanoid()));

const presets = [
  {
    title: "Notes",
    filter: [
      ...StreamSettings.defaultFilter,
      AttrsSchema.makeFilterExpr.cmp({ val: ["title", "exists", false] }),
    ],
    default: true,
  },
  {
    title: "Pages",
    filter: [
      ...StreamSettings.defaultFilter,
      AttrsSchema.makeFilterExpr.cmp({ val: ["title", "exists", true] }),
    ],
    default: false,
  },
];

function inlineToJSON(inline: Inline) {
  if (Predicate.isString(inline)) return { type: "text", text: inline };

  return { type: "backlink", attrs: { id: pageIds[inline.backlink] } };
}

function blockToJSON(block: Block) {
  if ("h1" in block) {
    return { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: block.h1 }] };
  }

  return { type: "paragraph", content: block.p.map(inlineToJSON) };
}

function buildPayload(
  blocks: Array<Block>,
  opts?: {
    preset?: { filter: AttrsSchema.Filter; default: boolean };
    date?: { recordId: RecordSchema.Id; date: string };
  },
): Uint8Array<ArrayBufferLike> {
  const yDoc = prosemirrorJSONToYDoc(
    RECORD_SCHEMA,
    { type: "doc", content: blocks.map(blockToJSON) },
    PROSEMIRROR_XML_FRAGMENT_KEY,
  );

  try {
    if (opts?.preset || opts?.date) {
      Effect.runSync(
        Effect.gen(function* () {
          const attrs = yield* Attrs.Service;

          if (opts.preset) {
            yield* attrs.initializePreset({ doc: yDoc, filter: opts.preset.filter });
            yield* attrs.setPresetDefault({ doc: yDoc, value: opts.preset.default });
          }

          if (opts.date) {
            yield* attrs.setProp({
              doc: yDoc,
              recordId: opts.date.recordId,
              propId: BuiltinAttrs.dateId,
              value: AttrsSchema.PropVal.cases.date.make({ val: opts.date.date }),
            });
          }
        }).pipe(Effect.provide(Attrs.Service.layer)),
      );
    }

    return Y.encodeStateAsUpdate(yDoc);
  } finally {
    yDoc.destroy();
  }
}

function event(
  recordId: RecordSchema.Id,
  payload: Uint8Array<ArrayBufferLike>,
  createdAt: DateTime.Utc,
): GraphBackupSchema.Record {
  return { recordId, payload, createdAt, id: nanoid() };
}

const now = DateTime.nowUnsafe();

const events: Array<GraphBackupSchema.Record> = [];

// Pages are created first (oldest), staggered by a second so order is stable.
for (const [index, [key, page]] of Record.toEntries(PAGES).entries()) {
  const createdAt = DateTime.add(DateTime.subtract(now, { days: 90 }), { seconds: index });
  events.push(event(pageIds[key], buildPayload(page.blocks), createdAt));
}

for (const [index, preset] of presets.entries()) {
  const createdAt = DateTime.add(DateTime.subtract(now, { days: 90 }), {
    seconds: Object.keys(PAGES).length + index,
  });

  events.push(
    event(
      RecordSchema.Id.make(nanoid()),
      buildPayload([{ h1: preset.title }], { preset }),
      createdAt,
    ),
  );
}

// Journal entries: pin the day via builtin:date in the same Yjs update.
for (const entry of ENTRIES) {
  const recordId = RecordSchema.Id.make(nanoid());
  const createdAt = DateTime.subtract(now, { days: entry.daysAgo });
  const date = toLocalDateString(createdAt);

  events.push(event(recordId, buildPayload(entry.blocks, { date: { recordId, date } }), createdAt));
}

events.sort((a, b) => DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt));

export const bundle = GraphBackup.fromEvents({
  version: 2,
  exportedAt: now,
  sourceGraphDisplayName: SOURCE_GRAPH_DISPLAY_NAME,
  events,
});

if (import.meta.main) {
  const outputPath = process.argv[2];

  if (process.argv.length !== 3 || !outputPath) {
    console.error("Usage: tsx scripts/generate-demo-graph.ts <output-path>");
    process.exit(1);
  }

  writeFileSync(outputPath, Effect.runSync(GraphBackupSchema.encodeFile(bundle)));
  console.log(
    `Wrote ${events.length} events (${Object.keys(PAGES).length} pages, ${ENTRIES.length} entries, ${presets.length} presets) to ${outputPath}`,
  );
}
