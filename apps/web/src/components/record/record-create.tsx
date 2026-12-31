import * as Model from "@manotes/model";
import type { RecordRepo } from "@manotes/shared/record.repo";
import { useAtom } from "../../lib/atom-solid";
import { Array, DateTime, Effect, Equal, Match, Option, Record, Result, Schema } from "effect";
import { nanoid } from "nanoid";
import { toast } from "../ui/sonner";
import { RecordFiles } from "../../lib/record-files";
import { MaterializedOpService, BranchRt } from "../../lib";
import { StreamSettings } from "@manotes/shared/record/stream-settings";
import { Filters } from "@manotes/shared/record/filters";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import type { UnknownNodeJSON } from "@manotes/shared/node-json";
import type { Hotkey } from "@tanstack/hotkeys";
import { ProsemirrorEncode } from "@manotes/shared/prosemirror/encode";
import { Attrs } from "@manotes/shared/attrs.service";
import { BuiltinAttrs } from "@manotes/shared/builtin-attrs";
import { McpEncryption } from "@manotes/api/mcp/encryption";
import { FileName } from "@manotes/shared/record/file-name";
import { RecordDoc } from "@manotes/shared/record/doc";
import * as Y from "yjs";
import type { EditorPool } from "./editor-pool";

export type CreateInput = {
  upload?: File;
  date?: string;
  payload?: Uint8Array<ArrayBufferLike>;
  pane?: PaneSchema.PaneStream;
  // When given, the new record's editor is booted into the pool so the row it
  // lands in reattaches the live ProseMirror DOM instead of rebooting.
  pool?: EditorPool.Pool;
};

const CreateRecord = BranchRt.bind((rt) => {
  return rt.fn(
    Effect.fn("ComponentsRecordCreate.createRecord")(function* (input: CreateInput) {
      const materializedOpService = yield* MaterializedOpService.Service;
      const recordId = Model.RecordId.make(nanoid());
      const payload = yield* resolvePayload(recordId, input);

      if (input.upload) yield* RecordFiles.save({ recordId, file: input.upload });

      const write = input.upload ? materializedOpService.upload : materializedOpService.edit;
      const record = yield* write({ recordId, payload, createdAt: yield* DateTime.now });

      if (input.pool) yield* input.pool.preload([record.id]);

      return record;
    }),
  );
});

const resolvePayload = Effect.fn("ComponentsRecordCreate.resolvePayload")(function* (
  recordId: Model.RecordId,
  input: CreateInput,
) {
  if (input.upload) return yield* filePayload(recordId, input.upload);

  const base = yield* basePayload(recordId, input);

  if (input.date === undefined) return base;

  return yield* withDate(recordId, base, input.date);
});

const basePayload = Effect.fn("ComponentsRecordCreate.basePayload")(function* (
  recordId: Model.RecordId,
  input: CreateInput,
) {
  if (input.payload !== undefined) return input.payload;

  if (input.pane !== undefined) return yield* prefilledPayload(recordId, input.pane);

  return ProsemirrorEncode.encodeDocument([{ type: "paragraph" }]);
});

const filePayload = Effect.fn("ComponentsRecordCreate.filePayload")(function* (
  recordId: Model.RecordId,
  file: File,
) {
  const attrs = yield* Attrs.Service;
  const { doc } = yield* makeDoc;

  const { title, extension } = FileName.fromUpload({ filename: file.name, recordId });
  ProsemirrorEncode.initializeDocument({ doc, content: [heading(title)] });
  yield* attrs.initializeFile({ doc, recordId, extension });

  return Y.encodeStateAsUpdate(doc);
}, Effect.scoped);

const withDate = Effect.fn("ComponentsRecordCreate.withDate")(function* (
  recordId: Model.RecordId,
  payload: Uint8Array<ArrayBufferLike>,
  date: string,
) {
  const { doc } = yield* makeDoc;

  yield* Effect.sync(() => Y.applyUpdate(doc, payload));
  const attrs = yield* Attrs.Service;

  yield* attrs.setProp({
    doc,
    recordId,
    propId: BuiltinAttrs.dateId,
    value: Model.PropValue.cases.date.make({ val: date }),
  });

  return yield* Effect.sync(() => Y.encodeStateAsUpdate(doc));
}, Effect.scoped);

/** Creates a record, surfacing progress through a toast and running `onCreated`. */
export function useCreateRecord() {
  const [, createRecord] = useAtom(CreateRecord, { mode: "promise" });

  return (input: CreateInput, onCreated?: (record: RecordRepo.Record) => void) => {
    return toast.promise(
      createRecord(input).then((record) => {
        onCreated?.(record);

        return record;
      }),
      {
        loading: "Creating...",
        success: () => "Record created",
        error: "Error while creating record",
      },
    );
  };
}

/** The keybinding that triggers record creation on a pane's focus node. */
export const shortcut: Hotkey[][] = [["Mod+Enter"]];

/** Builds a page payload: a record whose title materializes from a leading H1. */
export function pagePayload(title: string): Uint8Array<ArrayBufferLike> {
  return ProsemirrorEncode.encodeDocument([heading(title)]);
}

/** Seeds a new record's content from the stream pane's filters. */
export const prefilledPayload = Effect.fn("ComponentsRecordRecordCreate.prefilledPayload")(
  function* (recordId: Model.RecordId, pane: PaneSchema.PaneStream) {
    const comparisons = StreamSettings.requiredComparisons(pane.filter);
    const content = Array.empty<UnknownNodeJSON>();
    const tag = Option.getOrUndefined(StreamSettings.firstTag(pane.filter));

    if (needsHeading(comparisons)) content.push(heading("Untitled"));

    for (const id of StreamSettings.linksTo(pane.filter)) {
      content.push({
        type: "paragraph",
        content: [{ type: "backlink", attrs: { id } }],
      });
    }

    if (content.length === 0) content.push({ type: "paragraph" });

    const { doc } = yield* makeDoc;

    yield* Effect.sync(() => ProsemirrorEncode.initializeDocument({ doc, content }));

    const attrs = yield* Attrs.Service;

    yield* Match.value(tag).pipe(
      Match.when("prop", () => attrs.initializeProp({ doc })),
      Match.when("rule", () => {
        return attrs.initializeRule({ doc, targets: StreamSettings.defaultFilter });
      }),
      Match.when("preset", () => {
        return attrs.initializePreset({ doc, filter: StreamSettings.defaultFilter });
      }),
      Match.when("client", () => {
        return McpEncryption.generateKey().pipe(
          Effect.flatMap((key) => attrs.initializeClient({ doc, key })),
        );
      }),
      Match.when("owned", () => {
        return Array.findFirst(pane.filter, (expression) => {
          return Filters.enumOptions.match(expression).pipe(Result.getSuccess);
        }).pipe(
          Option.match({
            onNone: () => Effect.void,
            onSome: (enum_parent) => {
              return attrs.initializeEnumOption({ doc, enum_parent });
            },
          }),
        );
      }),
      Match.orElse(() => Effect.void),
    );

    yield* Effect.forEach(
      propertyDefaults(comparisons),
      ({ propId, value }) => attrs.setProp({ doc, recordId, propId, value }),
      { discard: true },
    );

    return yield* Effect.sync(() => Y.encodeStateAsUpdate(doc));
  },
  Effect.scoped,
);

function propertyDefaults(comparisons: readonly Model.FilterCmp[]) {
  const assignments = Array.filterMap(comparisons, (comparison) => {
    return Match.value(comparison).pipe(
      Match.when(
        [["prop", Schema.is(Model.RecordId)], "=", Schema.is(Model.PropValue)],
        ([[, propId], , value]) => ({ propId, value }),
      ),
      Match.result,
    );
  });

  // A filter can match different groups, but a new note has only one top-level slot per property.
  const groups = Array.groupBy(assignments, ({ propId }) => propId);

  return Array.flatMap(Record.values(groups), ([first, ...rest]) => {
    if (BuiltinAttrs.isBuiltin(first.propId)) return [];

    if (rest.some(({ value }) => !Equal.equals(value, first.value))) return [];

    return [first];
  });
}

function needsHeading(comparisons: readonly Model.FilterCmp[]): boolean {
  return Array.some(comparisons, (comparison) => {
    return Match.value(comparison).pipe(
      Match.when(["title", "exists", true], () => true),
      Match.when(["_tag", "=", Match.is("prop", "rule", "owned", "preset", "client")], () => true),
      Match.orElse(() => false),
    );
  });
}

const makeDoc = Effect.acquireRelease(
  Effect.sync(() => RecordDoc.make()),
  ({ doc }) => Effect.sync(() => doc.destroy()),
);

function heading(title: string): UnknownNodeJSON {
  return { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: title }] };
}

export * as RecordCreate from "./record-create";
