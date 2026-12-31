import * as Model from "@manotes/model";
import type * as Api from "@manotes/api";
import { RecordSchema } from "./record.schema";
import {
  Array,
  Context,
  Data,
  Deferred,
  DateTime,
  Effect,
  flow,
  Match,
  Option,
  Predicate,
  Record,
  Result,
  Schema,
} from "effect";
import { ProsemirrorMaterializer } from "./prosemirror-materializer.utils";
import { FileName } from "./record/file-name";
import { jsonFromNode } from "prosekit/core";
import { nanoid } from "nanoid";
import * as Y from "yjs";
import { initProseMirrorDoc, updateYFragment } from "y-prosemirror";
import { DB } from "./db.service";
import { OpLogWriter } from "./op-log-writer.service";
import { OpLog } from "./op-log.service";
import { collectBacklinkTargetIds } from "./materializer/backlink/target";
import { Materializer } from "./materializer.service";
import { MaterializationCheckpointRepo } from "./materialization-checkpoint.repo";
import { RecordRepo } from "./record.repo";
import { RECORD_SCHEMA } from "./prosemirror/app-schema";
import { getProsemirrorXmlFragment } from "./prosemirror/yjs";
import { EditDocument } from "./edit-document";
import { BacklinkLabels } from "./backlink-labels";
import { CliList } from "./list";
import { PropDef } from "./prop-def.service";
import { RuleRecord } from "./rule-record.service";
import { Attrs } from "./attrs.service";
import { ExecuteProps } from "./execute-props";

export type HostApi = Effect.Success<ReturnType<typeof makeMainApi | typeof makeApi>>;

export const makeMainApi = Effect.fn("ExecuteApi.makeMainApi")(function* (
  access: Model.TargetFilter = [],
) {
  const log = yield* OpLog.Service;
  const checkpoint = yield* MaterializationCheckpointRepo.Service;

  // The worker already runs the main materializer. Wait for it instead of running a second one.
  const waitForMain = Effect.gen(function* () {
    const seq = yield* log.getMaxLocalSeq().exec;
    yield* checkpoint.waitUntilAtLeast(seq);
  });

  const reads = yield* makeReads(waitForMain, access);
  const rejectWrite = () => Effect.fail(new OpLogWriter.ReadOnlyError());

  return {
    ...reads,
    editRecord: rejectWrite,
    createRecord: rejectWrite,
  };
});

export class AccessDenied extends Data.TaggedError("ExecuteApi.AccessDenied")<{
  message: string;
}> {}

export const RunDenial = Context.Reference<Deferred.Deferred<never, AccessDenied> | undefined>(
  "ExecuteApi.RunDenial",
  { defaultValue: () => undefined },
);

// Record the denial before rollback. An unfinished host call can be interrupted
// during rollback, before its error reaches Psychoscript.
const deny = Effect.fn("ExecuteApi.deny")(function* (message: string) {
  const error = new AccessDenied({ message });
  const denied = yield* RunDenial;

  if (denied) yield* Deferred.fail(denied, error);

  return yield* error;
}, Effect.uninterruptible);

export type Upload = {
  readonly name: string;
  readonly filename: string;
  readonly recordId: Model.RecordId;
};

export const makeApi = Effect.fn("ExecuteApi.makeApi")(function* (
  access: Model.TargetFilter = [],
  uploads: ReadonlyArray<Upload> = [],
) {
  const db = yield* DB.Service;
  const recordRepo = yield* RecordRepo.Service;
  const log = yield* OpLog.Service;
  const writer = yield* OpLogWriter.Service;
  const materializer = yield* Materializer.Service;
  const attrs = yield* Attrs.Service;
  const reads = yield* makeReads(materializer.catchUp(), access);

  const checkAccess = Effect.fn("ExecuteApi.checkAccess")(function* (
    targets: readonly Model.RecordId[],
    message: string,
  ) {
    if (access.length === 0) return;
    const ids = Array.dedupe(targets);

    if (!Array.isArrayNonEmpty(ids)) return;
    const visible = yield* recordRepo.listIds({ filter: access, ids });

    if (visible.length !== ids.length) return yield* deny(message);
  });

  const save = Effect.fn("ExecuteApi.save")(function* (
    recordId: Model.RecordId,
    update: { readonly payload: Uint8Array; readonly targets: readonly Model.RecordId[] },
    write: OpLogWriter.Writer["edit"] | OpLogWriter.Writer["upload"],
  ) {
    // Check targets before the new backlink can make them visible.
    yield* checkAccess(update.targets, "Link target not found or outside client access.");
    const op = yield* write({ recordId, payload: update.payload, createdAt: yield* DateTime.now });
    yield* materializer.materializeRecordUpTo({ recordId, upToLocalSeq: op.localSeq });
    yield* checkAccess([recordId], "The resulting record is outside client access.");
  });

  const editRecord = Effect.fn("ExecuteApi.editRecord")(function* (
    id: Model.RecordId,
    ops: readonly Api.UpdateOp[],
  ) {
    // Read, edit, and save in one SQLite transaction. A concurrent writer cannot
    // slip between a separate stale check and the insert; a lock conflict fails.
    yield* db.transaction(
      Effect.gen(function* () {
        // Include edits left by an interrupted command before taking the snapshot.
        yield* materializer.materializeRecordUpTo({
          recordId: id,
          upToLocalSeq: yield* log.getMaxLocalSeq().exec,
        });
        const found = yield* recordRepo.findByIdWithBacklinks(id, access);

        if (Option.isNone(found)) {
          const message = `Record not found: ${id}`;

          if (access.length > 0) return yield* deny(message);

          return yield* Effect.fail(new Error(message));
        }

        const { record, backlinks } = found.value;

        const resolved = resolveOps(ops);

        // Match the same backlink labels shown in exported Markdown.
        const update = yield* createUpdate({
          recordId: id,
          snapshot: record.materializedYUpdate,
          body: resolved.body,
          attr: resolved.attr,
          backlinkLabels: BacklinkLabels.buildCache(backlinks),
        });

        // Body no-ops are skipped; requested attr operations produce an update.
        if (update === null) return;

        yield* save(id, update, writer.edit);
      }),
    );
  });

  const createRecord = Effect.fn("ExecuteApi.createRecord")(function* (
    request: Api.CreateInit,
    ops: readonly Api.CreateOp[],
  ) {
    const init = yield* resolveInit(request, uploads);
    const id = yield* Schema.decodeEffect(RecordSchema.CreateId)(init.id ?? nanoid());

    return yield* db.transaction(
      Effect.gen(function* () {
        // An existing record may still be represented only by unmaterialized edits.
        yield* materializer.materializeRecordUpTo({
          recordId: id,
          upToLocalSeq: yield* log.getMaxLocalSeq().exec,
        });
        const existing = yield* recordRepo.findById(id);

        if (Option.isSome(existing)) {
          return yield* Effect.fail(new Error(`Record already exists: ${id}`));
        }

        const resolved = resolveOps(ops);

        const update = yield* createInitialUpdate({
          recordId: id,
          init,
          body: resolved.body,
          attr: resolved.attr,
        });

        const write = Predicate.isTagged(init, "file") ? writer.upload : writer.edit;
        yield* save(id, update, write);

        return id;
      }),
    );
  });

  const provideAttrs = Effect.provideService(Attrs.Service, attrs);

  return {
    ...reads,
    editRecord: flow(editRecord, provideAttrs),
    createRecord: flow(createRecord, provideAttrs),
  };
});

const makeReads = Effect.fnUntraced(function* <E>(
  beforeRead: Effect.Effect<void, E>,
  access: Model.TargetFilter,
) {
  const records = yield* RecordRepo.Service;
  const defs = yield* PropDef.Service;
  const rules = yield* RuleRecord.Service;

  const list = Effect.fn("ExecuteApi.list")(function* (options?: Api.ListOpts) {
    yield* beforeRead;

    return yield* CliList.list(options, access).pipe(
      Effect.provideService(RecordRepo.Service, records),
      Effect.provideService(PropDef.Service, defs),
      Effect.provideService(RuleRecord.Service, rules),
    );
  });

  const listProps = Effect.fn("ExecuteApi.listProps")(function* () {
    yield* beforeRead;

    return yield* defs.listDefs(access).exec;
  });

  return { list, listProps };
});

function resolveOps(ops: readonly Api.UpdateOp[]) {
  const [body, attr] = Array.partition(ops, (op) => {
    if (op.kind === "body.append" || op.kind === "body.replace") return Result.succeed(op);

    return Result.fail(op);
  });

  return { body, attr };
}

// The host supplies the ID and filename. Scripts only see the upload name.
const resolveInit = Effect.fnUntraced(function* (
  init: Api.CreateInit,
  uploads: ReadonlyArray<Upload>,
) {
  if (!Predicate.isTagged(init, "file")) return init;

  const upload = uploads.find((file) => file.name === init.upload);

  if (!upload) return yield* Effect.fail(new Error(`Missing file upload: ${init.upload}`));

  const { title, extension } = FileName.fromUpload(upload);

  return { _tag: init._tag, id: upload.recordId, title, extension } as const;
});

type ResolvedInit = Effect.Success<ReturnType<typeof resolveInit>>;

const initializeAttrs = Effect.fn("ExecuteApi.initializeAttrs")(function* (opts: {
  readonly doc: Y.Doc;
  readonly init: ResolvedInit;
}) {
  const attrs = yield* Attrs.Service;

  yield* Match.value(opts.init).pipe(
    Match.tag("file", (init) => {
      return attrs.initializeFile({
        doc: opts.doc,
        recordId: init.id,
        extension: init.extension,
      });
    }),
    Match.tag("note", () => Effect.void),
    Match.tag("preset", (init) => {
      return Effect.gen(function* () {
        yield* attrs.initializePreset({ doc: opts.doc, filter: init.preset_filter });

        if (init.preset_default !== undefined) {
          yield* attrs.setPresetDefault({ doc: opts.doc, value: init.preset_default });
        }
      });
    }),
    Match.tag("prop", (init) => {
      return Effect.gen(function* () {
        yield* attrs.initializeProp({
          doc: opts.doc,
          type: init.prop_type,
          defaultValue: init.prop_default,
        });

        if (init.prop_type === "link" && init.prop_targets !== undefined) {
          yield* attrs.setPropTargets({ doc: opts.doc, targets: init.prop_targets });
        }
      });
    }),
    Match.tag("rule", (init) => {
      return Effect.gen(function* () {
        yield* attrs.initializeRule({ doc: opts.doc, targets: init.rule_targets });

        if (init.rule_storage !== undefined) {
          yield* attrs.setRuleStorage({ doc: opts.doc, storage: init.rule_storage });
        }

        if (init.rule_expects !== undefined) {
          for (const [propId, value] of Record.toEntries(init.rule_expects)) {
            yield* attrs.setRuleExpectation({
              doc: opts.doc,
              propId: Model.RecordId.make(propId),
              value,
            });
          }
        }
      });
    }),
    Match.tag("owned", (init) => {
      return attrs.initializeEnumOption({ doc: opts.doc, enum_parent: init.owned_parent });
    }),
    Match.exhaustive,
  );
});

const applyAttrOp = Effect.fn("ExecuteApi.applyAttrOp")(function* (opts: {
  readonly doc: Y.Doc;
  readonly recordId: Model.RecordId;
  readonly op: Api.AttrOp;
}) {
  const attrs = yield* Attrs.Service;

  yield* Match.value(opts.op).pipe(
    Match.when({ kind: "prop.set" }, (op) => {
      return ExecuteProps.apply({ doc: opts.doc, recordId: opts.recordId, op });
    }),
    Match.when({ kind: "prop.clear" }, (op) => {
      return ExecuteProps.apply({ doc: opts.doc, recordId: opts.recordId, op });
    }),
    Match.when({ kind: "preset_filter.set" }, (op) => {
      return attrs.setPresetFilter({ doc: opts.doc, filter: op.value });
    }),
    Match.when({ kind: "preset_default.set" }, (op) => {
      return attrs.setPresetDefault({ doc: opts.doc, value: op.value });
    }),
    Match.when({ kind: "prop_type.set" }, (op) => {
      return attrs.setPropType({ doc: opts.doc, type: op.value });
    }),
    Match.when({ kind: "prop_default.set" }, (op) => {
      return attrs.setPropDefault({ doc: opts.doc, value: op.value });
    }),
    Match.when({ kind: "prop_default.clear" }, () => {
      return attrs.clearPropDefault({ doc: opts.doc });
    }),
    Match.when({ kind: "prop_targets.set" }, (op) => {
      return attrs.setPropTargets({ doc: opts.doc, targets: op.value });
    }),
    Match.when({ kind: "prop_targets.clear" }, () => {
      return attrs.setPropTargets({ doc: opts.doc, targets: undefined });
    }),
    Match.when({ kind: "rule_storage.set" }, (op) => {
      return attrs.setRuleStorage({ doc: opts.doc, storage: op.value });
    }),
    Match.when({ kind: "rule_targets.set" }, (op) => {
      return attrs.setRuleTargets({ doc: opts.doc, targets: op.value });
    }),
    Match.when({ kind: "rule_expects.set" }, (op) => {
      return attrs.setRuleExpectation({ doc: opts.doc, propId: op.propId, value: op.value });
    }),
    Match.when({ kind: "rule_expects.clear" }, (op) => {
      return attrs.clearRuleExpectation({ doc: opts.doc, propId: op.propId });
    }),
    Match.exhaustive,
  );
});

const createInitialUpdate = Effect.fn("ExecuteApi.createInitialUpdate")(function* (opts: {
  readonly recordId: Model.RecordId;
  readonly init: ResolvedInit;
  readonly body: readonly EditDocument.Edit[];
  readonly attr: readonly Api.AttrOp[];
}) {
  const doc = yield* Effect.try({
    try: () => createInitialDocument(opts),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

  const yDoc = yield* Effect.acquireRelease(
    Effect.sync(() => new Y.Doc()),
    (yDoc) => Effect.sync(() => yDoc.destroy()),
  );

  const fragment = getProsemirrorXmlFragment(yDoc);
  const { meta } = initProseMirrorDoc(fragment, RECORD_SCHEMA);
  updateYFragment(yDoc, fragment, doc, meta);

  yield* initializeAttrs({ doc: yDoc, init: opts.init });

  for (const op of opts.attr) {
    yield* applyAttrOp({ doc: yDoc, recordId: opts.recordId, op });
  }

  const defaultValue = Predicate.isTagged(opts.init, "prop") ? opts.init.prop_default : undefined;

  return {
    payload: Y.encodeStateAsUpdate(yDoc),
    targets: [
      ...collectBacklinkTargetIds(jsonFromNode(doc)),
      ...linkValues(opts.attr),
      ...(Predicate.isTagged(defaultValue, "link") ? [defaultValue.val] : []),
    ],
  };
}, Effect.scoped);

function createInitialDocument(opts: {
  readonly init: ResolvedInit;
  readonly body: readonly EditDocument.Edit[];
}) {
  // Creation must persist the empty paragraph too; a date edit alone has no body.
  const blank = RECORD_SCHEMA.node("doc", null, [RECORD_SCHEMA.node("paragraph")]);
  const body = EditDocument.apply(blank, opts.body);

  if (!Predicate.isTagged(opts.init, "file")) return body;

  // Let a script supply its own title, including one after other blocks.
  if (ProsemirrorMaterializer.findFirstH1Text(jsonFromNode(body))) return body;

  const heading = RECORD_SCHEMA.node("heading", { level: 1 }, RECORD_SCHEMA.text(opts.init.title));

  if (body.eq(blank)) return RECORD_SCHEMA.node("doc", null, [heading]);

  return body.copy(body.content.addToStart(heading));
}

const createUpdate = Effect.fn("ExecuteApi.createUpdate")(function* (opts: {
  readonly recordId: Model.RecordId;
  readonly snapshot: RecordRepo.MaterializedYUpdate;
  readonly body: readonly EditDocument.Edit[];
  readonly attr: readonly Api.AttrOp[];
  readonly backlinkLabels: ReadonlyMap<Model.RecordId, string>;
}) {
  if (opts.body.length === 0 && opts.attr.length === 0) return null;

  // Destroy the private document before persisting any edits.
  const yDoc = yield* Effect.acquireRelease(
    Effect.sync(() => new Y.Doc()),
    (yDoc) => Effect.sync(() => yDoc.destroy()),
  );

  if (opts.snapshot !== null) Y.applyUpdate(yDoc, opts.snapshot);
  const fragment = getProsemirrorXmlFragment(yDoc);
  const { doc, meta } = initProseMirrorDoc(fragment, RECORD_SCHEMA);

  const updated = yield* Effect.try({
    try: () => {
      return EditDocument.apply(doc, opts.body, {
        backlinkLabel: (id) => opts.backlinkLabels.get(id),
      });
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

  const bodyChanged = !updated.eq(doc);

  // Preserve body-only no-op handling; requested attr operations still run.
  if (!bodyChanged && opts.attr.length === 0) return null;

  const stateVector = Y.encodeStateVector(yDoc);

  if (bodyChanged) updateYFragment(yDoc, fragment, updated, meta);

  for (const op of opts.attr) {
    yield* applyAttrOp({ doc: yDoc, recordId: opts.recordId, op });
  }

  // Access applies to new target IDs. Repeating an existing link to a hidden
  // record is allowed because it creates no new backlink relationship.
  const added = bodyChanged
    ? Array.difference(
        collectBacklinkTargetIds(jsonFromNode(updated)),
        collectBacklinkTargetIds(jsonFromNode(doc)),
      )
    : [];

  return {
    payload: Y.encodeStateAsUpdate(yDoc, stateVector),
    targets: [...added, ...linkValues(opts.attr)],
  };
}, Effect.scoped);

function linkValues(ops: readonly Api.AttrOp[]) {
  return Array.flatMap(ops, (op) => {
    if (op.kind !== "prop.set" && op.kind !== "prop_default.set") return [];

    return Predicate.isTagged(op.value, "link") ? [op.value.val] : [];
  });
}

export * as ExecuteApi from "./execute-api.ts";
