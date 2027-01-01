import { CreateNoteInit } from "@manotes/api";
import * as Model from "@manotes/model";
import { PropDef } from "@manotes/shared/prop-def.service";
import { RuleRecord } from "@manotes/shared/rule-record.service";
import { Attrs } from "@manotes/shared/attrs.service";
import { AttrsSchema } from "@manotes/shared/attrs.schema";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import dedent from "dedent";
import { Console, DateTime, Effect, type FileSystem, Layer, Result } from "effect";
import { Query } from "effect-qb";
import { Tables } from "@manotes/shared/db.tables";
import { Reactivity } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { initProseMirrorDoc, prosemirrorJSONToYDoc, updateYFragment } from "y-prosemirror";
import * as Y from "yjs";
import { DB } from "@manotes/shared/db.service";
import { Materializer } from "@manotes/shared/materializer.service";
import type { UnknownNodeJSON } from "@manotes/shared/node-json";
import { PresetRecordRepo } from "@manotes/shared/preset-record.repo";
import { RecordRepo } from "@manotes/shared/record.repo";
import { RECORD_SCHEMA } from "@manotes/shared/prosemirror/app-schema";
import { toLocalDateString } from "@manotes/shared/temporal/utils";
import { MdParse } from "@manotes/shared/prosemirror/md/parse";
import { MdSerialize } from "@manotes/shared/prosemirror/md/serialize";
import {
  getProsemirrorXmlFragment,
  PROSEMIRROR_XML_FRAGMENT_KEY,
} from "@manotes/shared/prosemirror/yjs";
import { ExecuteScript } from "@manotes/shared/execute-script";
import { NodeTestRuntime } from "./node-runtime";
import { BacklinkLabels } from "@manotes/shared/backlink-labels";
import { CliList } from "@manotes/shared/list";
import { OpRepo } from "@manotes/shared/oplog/op.repo";
import { OpLogWriter } from "@manotes/shared/op-log-writer.service";
import { OpLog } from "@manotes/shared/op-log.service";
import { ExecuteApi } from "@manotes/shared/execute-api";
import { RecordDoc } from "@manotes/shared/record/doc";
import { YSchema } from "@manotes/shared/y-schema";

const RECORD_ID = Model.RecordId.make("record-1");

const INITIAL_MARKDOWN = dedent`
  # Plan

  Alpha.
`;

type RuntimeServices =
  | DB.Service
  | OpLog.Service
  | OpLogWriter.Service
  | OpRepo.Service
  | Materializer.Service
  | RecordRepo.Service
  | FileSystem.FileSystem
  | PropDef.Service
  | RuleRecord.Service
  | Attrs.Service;

describe("ExecuteApi.editRecord", () => {
  it("does not grant edit access through a backlink added during the run", async () => {
    await runIntegration(
      Effect.gen(function* () {
        const hidden = Model.RecordId.make("hidden");
        yield* seedRecord(RECORD_ID, "# Allowed");
        yield* seedRecord(hidden, "Private", 2);
        const expr = Model.makeTargetFilterExpr;

        const access = [
          expr.or({
            val: [
              expr.cmp({ val: ["id", "=", RECORD_ID] }),
              expr.cmp({ val: [["link", "<-", RECORD_ID], "exists", true] }),
            ],
          }),
        ];

        const api = yield* ExecuteApi.makeApi(access);

        const denied = yield* Effect.flip(
          api.editRecord(RECORD_ID, [
            { kind: "body.append", markdown: "[Link](manotes://record/hidden)" },
          ]),
        );

        expect(denied).toBeInstanceOf(ExecuteApi.AccessDenied);
        const records = yield* RecordRepo.Service;
        expect(yield* records.listIds({ filter: access, ids: [hidden] })).toEqual([]);
      }),
    );
  });

  it("keeps existing hidden links and checks new Markdown and property targets", async () => {
    await runIntegration(
      Effect.gen(function* () {
        const hidden = Model.RecordId.make("hidden");
        yield* seedRecord(RECORD_ID, "# Allowed\n\n[Old](manotes://record/hidden)");
        yield* seedRecord(hidden, "Private", 2);

        const api = yield* ExecuteApi.makeApi([
          Model.makeTargetFilterExpr.cmp({ val: ["title", "exists", true] }),
        ]);

        const page = yield* api.createRecord(CreateNoteInit.make({}), [
          { kind: "body.append", markdown: "# New" },
        ]);

        yield* api.editRecord(RECORD_ID, [
          { kind: "body.append", markdown: `[New](manotes://record/${page})` },
        ]);
        const records = yield* RecordRepo.Service;
        const before = yield* records.getById(RECORD_ID);
        expect(JSON.stringify(before.content)).toContain("hidden");
        expect(JSON.stringify(before.content)).toContain(page);

        const propId = Model.RecordId.make("related");
        const value = Model.PropValue.cases.link.make({ val: hidden });

        const denied = yield* Effect.flip(
          api.editRecord(RECORD_ID, [
            { kind: "prop.set", propId, ruleId: Model.RecordId.make("task"), value },
          ]),
        );

        expect(denied).toBeInstanceOf(ExecuteApi.AccessDenied);

        const missing = yield* Effect.flip(
          api.createRecord(CreateNoteInit.make({}), [
            { kind: "body.append", markdown: "# [Link](manotes://record/missing)" },
          ]),
        );

        expect(missing).toBeInstanceOf(ExecuteApi.AccessDenied);
        expect(yield* records.getById(RECORD_ID)).toEqual(before);
      }),
    );
  });

  it("sets and clears builtin:date without changing content, falling back to createdAt", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* seedRecord(RECORD_ID, INITIAL_MARKDOWN);
        const recordRepo = yield* RecordRepo.Service;
        const opRepo = yield* OpRepo.Service;
        const before = yield* recordRepo.getById(RECORD_ID);

        yield* runTestScript(dedent`
          await api.editRecord("${RECORD_ID}", [
            { kind: "prop.set", propId: "builtin:date", value: { _tag: "date", val: "2024-02-29" } },
          ]);
        `);

        const after = yield* recordRepo.getById(RECORD_ID);
        expect(after.date).toBe("2024-02-29");
        expect(after.content).toEqual(before.content);
        expect(after.createdAt).toEqual(before.createdAt);
        const pending = yield* opRepo.find({ filter: { pending: true }, limit: 10 }).exec;
        expect(pending).toHaveLength(1);
        expect(after.updatedAt).toEqual(pending[0]!.createdAt);

        yield* runTestScript(dedent`
          await api.editRecord("${RECORD_ID}", [
            { kind: "prop.clear", propId: "builtin:date" },
          ]);
        `);

        const cleared = yield* recordRepo.getById(RECORD_ID);
        expect(cleared.date).toBe(toLocalDateString(before.createdAt));
        expect(cleared.content).toEqual(before.content);
        expect(yield* opRepo.countPending()).toBe(2);
      }),
    );
  });

  it("saves mixed body and builtin:date edits in a single operation", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* seedRecord(RECORD_ID, INITIAL_MARKDOWN);
        yield* runTestScript(dedent`
          await api.editRecord("${RECORD_ID}", [
            { kind: "prop.set", propId: "builtin:date", value: { _tag: "date", val: "2025-01-01" } },
            { kind: "body.replace", text: "Alpha", with: "Beta" },
            { kind: "prop.set", propId: "builtin:date", value: { _tag: "date", val: "2024-02-29" } },
          ]);
        `);
        const recordRepo = yield* RecordRepo.Service;
        const opRepo = yield* OpRepo.Service;
        const record = yield* recordRepo.getById(RECORD_ID);
        expect(record.date).toBe("2024-02-29");
        expect(markdownFromContent(record.content)).toBe("# Plan\n\nBeta.\n");
        expect(yield* opRepo.find({ filter: { pending: true }, limit: 10 }).exec).toHaveLength(1);
      }),
    );
  });

  it("rejects invalid builtin:date values and rolls back dates when body edits fail", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* seedRecord(RECORD_ID, INITIAL_MARKDOWN);
        const recordRepo = yield* RecordRepo.Service;
        const opRepo = yield* OpRepo.Service;
        const before = yield* recordRepo.getById(RECORD_ID);

        for (const edits of [
          `[
            { kind: "body.replace", text: "Alpha", with: "Beta" },
            { kind: "prop.set", propId: "builtin:date", value: { _tag: "date", val: "2025-02-29" } },
          ]`,
          `[
            { kind: "prop.set", propId: "builtin:date", value: { _tag: "date", val: "2024-02-29" } },
            { kind: "body.replace", text: "missing", with: "never saved" },
          ]`,
        ]) {
          const result = yield* runTestScript(dedent`
            await api.editRecord("${RECORD_ID}", ${edits});
          `).pipe(Effect.result);

          expect(Result.isFailure(result)).toBe(true);
          expect(yield* opRepo.countPending()).toBe(0);
          expect(yield* recordRepo.getById(RECORD_ID)).toEqual(before);
        }
      }),
    );
  });

  it("matches exported backlink labels and preserves their destination IDs", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* seedRecord(Model.RecordId.make("linked-record"), "# Manotes");
        yield* seedRecord(
          RECORD_ID,
          "Sync [Manotes](manotes://record/linked-record) and [missing](manotes://record/missing).",
          2,
        );
        const recordRepo = yield* RecordRepo.Service;
        const labels = BacklinkLabels.buildCache(yield* recordRepo.findAllNotes().exec);
        const record = yield* recordRepo.getById(RECORD_ID);

        const exported = MdSerialize.serialize(RECORD_SCHEMA.nodeFromJSON(record.content), {
          backlinkLabel: (id) => labels.get(id),
        });

        expect(exported).toBe(
          "Sync [Manotes](manotes://record/linked-record) and [missing](manotes://record/missing).\n",
        );

        yield* runTestScript(dedent`
          await api.editRecord("${RECORD_ID}", [{
            kind: "body.replace",
            text: ${JSON.stringify(exported.trimEnd())},
            with: ${JSON.stringify(`- [ ] ${exported.trimEnd()}`)},
          }]);
        `);

        const updated = yield* recordRepo.getById(RECORD_ID);
        expect(markdownFromContent(updated.content)).toBe(
          "- [ ] Sync [linked-record](manotes://record/linked-record) and [missing](manotes://record/missing).\n",
        );
      }),
    );
  });

  it("exposes editing and creation and writes one operation for an ordered edit batch", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* seedRecord(RECORD_ID, INITIAL_MARKDOWN);
        const opRepo = yield* OpRepo.Service;
        const log = yield* OpLog.Service;
        const recordRepo = yield* RecordRepo.Service;

        expect(yield* opRepo.countPending()).toBe(0);

        yield* runTestScript(dedent`
          if (Object.keys(api).sort().join(",") !== "createRecord,downloadFile,editRecord,list,listProps,recordRef,showList,streamRef") throw new Error("unexpected API");
          await api.editRecord("${RECORD_ID}", [
            { kind: "body.replace", text: "Alpha", with: "Beta" },
            { kind: "body.append", markdown: "Beta follows." },
            { kind: "body.replace", text: "Beta", with: "Done", occurrence: "all" },
          ]);
        `);

        const edits = yield* log.allVisibleRecordOps(RECORD_ID);
        const record = yield* recordRepo.getById(RECORD_ID);

        const expected = `${dedent`
          # Plan

          Done.

          Done follows.
        `}\n`;

        expect(edits).toHaveLength(2);
        expect(yield* opRepo.countPending()).toBe(1);
        expect(markdownFromContent(record.content)).toBe(expected);
        expect(markdownAfterReplay(edits.map((edit) => edit.payload))).toBe(expected);
        expect(stateVectorAfterReplay(edits.map((edit) => edit.payload))).toEqual(
          stateVectorAfterReplay([requireSnapshot(record.materializedYUpdate)]),
        );
        yield* opRepo.markCommitted({ opId: edits[1]!.id, commitSeq: 2 });
        expect(yield* opRepo.countPending()).toBe(0);
      }),
    );
  });

  it("lets sequential calls edit the latest materialized content", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* seedRecord(RECORD_ID, INITIAL_MARKDOWN);
        const log = yield* OpLog.Service;
        const recordRepo = yield* RecordRepo.Service;

        yield* runTestScript(dedent`
          await api.editRecord("${RECORD_ID}", [{ kind: "body.replace", text: "Alpha", with: "Beta" }]);
          await api.editRecord("${RECORD_ID}", [{ kind: "body.replace", text: "Beta", with: "Gamma" }]);
        `);

        const edits = yield* log.allVisibleRecordOps(RECORD_ID);
        const record = yield* recordRepo.getById(RECORD_ID);

        expect(edits).toHaveLength(3);
        expect(markdownFromContent(record.content)).toBe(
          `${dedent`
          # Plan

          Gamma.
        `}\n`,
        );
      }),
    );
  });

  it("serializes concurrent calls without losing either edit", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* seedRecord(RECORD_ID, INITIAL_MARKDOWN);
        const log = yield* OpLog.Service;
        const recordRepo = yield* RecordRepo.Service;

        yield* runTestScript(dedent`
          await Promise.all([
            api.editRecord("${RECORD_ID}", [{ kind: "body.append", markdown: "First concurrent append." }]),
            api.editRecord("${RECORD_ID}", [{ kind: "body.append", markdown: "Second concurrent append." }]),
          ]);
        `);

        const edits = yield* log.allVisibleRecordOps(RECORD_ID);
        const markdown = markdownFromContent((yield* recordRepo.getById(RECORD_ID)).content);

        expect(edits).toHaveLength(3);
        expect(markdown).toContain("First concurrent append.\n");
        expect(markdown).toContain("Second concurrent append.\n");
      }),
    );
  });

  it("does not write operations for no-op or cancelling edits", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* seedRecord(RECORD_ID, INITIAL_MARKDOWN);
        const log = yield* OpLog.Service;
        const recordRepo = yield* RecordRepo.Service;

        yield* runTestScript(dedent`
          await api.editRecord("${RECORD_ID}", [{ kind: "body.replace", text: "Alpha", with: "Alpha" }]);
          await api.editRecord("${RECORD_ID}", [
            { kind: "body.replace", text: "Alpha", with: "Beta" },
            { kind: "body.replace", text: "Beta", with: "Alpha" },
          ]);
        `);

        expect(yield* log.allVisibleRecordOps(RECORD_ID)).toHaveLength(1);
        expect(markdownFromContent((yield* recordRepo.getById(RECORD_ID)).content)).toBe(
          `${INITIAL_MARKDOWN}\n`,
        );
      }),
    );
  });

  it("rolls back the whole batch when a later edit fails", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* seedRecord(RECORD_ID, INITIAL_MARKDOWN);
        const log = yield* OpLog.Service;
        const recordRepo = yield* RecordRepo.Service;

        const result = yield* runTestScript(dedent`
          await api.editRecord("${RECORD_ID}", [
            { kind: "body.replace", text: "Alpha", with: "Beta" },
            { kind: "body.replace", text: "missing", with: "never saved" },
          ]);
        `).pipe(Effect.result);

        expect(Result.isFailure(result)).toBe(true);

        if (Result.isFailure(result)) expect(String(result.failure)).toMatch(/found 0/);

        expect(yield* log.allVisibleRecordOps(RECORD_ID)).toHaveLength(1);
        expect(markdownFromContent((yield* recordRepo.getById(RECORD_ID)).content)).toBe(
          `${INITIAL_MARKDOWN}\n`,
        );
      }),
    );
  });

  it("catches up an unmaterialized edit before editing", async () => {
    await runIntegration(
      Effect.gen(function* () {
        const seeded = yield* seedRecord(RECORD_ID, INITIAL_MARKDOWN);
        const log = yield* OpLog.Service;
        const writer = yield* OpLogWriter.Service;
        const recordRepo = yield* RecordRepo.Service;

        const pendingMarkdown = dedent`
          # Plan

          Remote pending.
        `;

        const pending = yield* writer.edit({
          recordId: RECORD_ID,
          payload: deltaFromMarkdown(seeded.update, pendingMarkdown),
          createdAt: yield* DateTime.now,
        });

        expect((yield* recordRepo.getById(RECORD_ID)).lastAppliedLocalSeq).toBe(seeded.localSeq);

        yield* runTestScript(dedent`
          await api.editRecord("${RECORD_ID}", [
            { kind: "body.replace", text: "Remote pending", with: "Caught up" },
          ]);
        `);

        const edits = yield* log.allVisibleRecordOps(RECORD_ID);
        const record = yield* recordRepo.getById(RECORD_ID);

        expect(edits).toHaveLength(3);
        expect(record.lastAppliedLocalSeq).toBeGreaterThan(pending.localSeq);
        expect(markdownFromContent(record.content)).toBe(
          `${dedent`
          # Plan

          Caught up.
        `}\n`,
        );
      }),
    );
  });
});

describe("ExecuteApi prop operations", () => {
  it("materializes mixed edits, all value types and grouped assignments and replays the edit", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* seedRecord(RECORD_ID, INITIAL_MARKDOWN);

        yield* runTestScript(`
        await api.editRecord("${RECORD_ID}", [
          { kind: "body.replace", text: "Alpha", with: "Beta" },
          { kind: "prop.set", propId: "builtin:date", value: { _tag: "date", val: "2024-02-29" } },
          { kind: "prop.set", propId: "builtin:archived", value: { _tag: "bool", val: true } },
          { kind: "prop.set", propId: "caption", value: { _tag: "text", val: "hello" } },
          { kind: "prop.set", propId: "priority", value: { _tag: "number", val: 2 } },
          { kind: "prop.set", propId: "status", value: { _tag: "enum", val: "foreign-option" } },
          { kind: "prop.set", propId: "related", value: { _tag: "link", val: "missing-target" } },
          { kind: "prop.set", propId: "priority", ruleId: "task", value: { _tag: "number", val: 3 } },
        ]);
        const [record] = await api.list({ filter: [{ _tag: "cmp", val: ["id", "=", "${RECORD_ID}"] }] });
        if (record.date !== "2024-02-29" || !record.markdown.includes("Beta")) throw new Error("body/date visibility");
        const archived = record.props.top.find(prop => prop.propId === "builtin:archived");
        if (archived.value.state.value.val !== true) throw new Error("top prop visibility");
        const group = record.props.groups.find(group => group.ruleId === "task");
        if (group.props[0].value.state.value.val !== 3) throw new Error("group prop visibility");
      `);

        const records = yield* RecordRepo.Service;
        const opRepo = yield* OpRepo.Service;
        const log = yield* OpLog.Service;
        const db = yield* DB.Service;
        const record = yield* records.getById(RECORD_ID);
        expect(record.date).toBe("2024-02-29");
        expect(record.text).toContain("Beta");
        expect(yield* opRepo.find({ filter: { pending: true }, limit: 10 }).exec).toHaveLength(1);

        const rows = yield* db.query(
          Query.select(Tables.props.columns).pipe(
            Query.from(Tables.props),
            Query.where(Query.eq(Tables.props.recordId, RECORD_ID)),
          ),
        );

        expect(rows).toHaveLength(7);
        expect(rows).toEqual(
          expect.arrayContaining([
            {
              recordId: RECORD_ID,
              path: [],
              propId: "priority",
              value: Model.PropValue.cases.number.make({ val: 2 }),
            },
            {
              recordId: RECORD_ID,
              path: ["task"],
              propId: "priority",
              value: Model.PropValue.cases.number.make({ val: 3 }),
            },
          ]),
        );

        const updates = yield* log.allVisibleRecordOps(RECORD_ID);
        expect(updates).toHaveLength(2);
        const doc = replay(updates.map((edit) => edit.payload));

        try {
          const saved = yield* YSchema.exportLoose(RecordDoc.fromDoc({ doc }).attrs);
          expect(saved.props).toEqual({
            "builtin:date": Model.PropValue.cases.date.make({ val: "2024-02-29" }),
            "builtin:archived": Model.PropValue.cases.bool.make({ val: true }),
            caption: Model.PropValue.cases.text.make({ val: "hello" }),
            priority: Model.PropValue.cases.number.make({ val: 2 }),
            status: Model.PropValue.cases.enum.make({
              val: Model.RecordId.make("foreign-option"),
            }),
            related: Model.PropValue.cases.link.make({
              val: Model.RecordId.make("missing-target"),
            }),
            task: AttrsSchema.PropGroup.make({
              props: {
                [Model.RecordId.make("priority")]: Model.PropValue.cases.number.make({
                  val: 3,
                }),
              },
            }),
          });
        } finally {
          doc.destroy();
        }
      }),
    );
  });

  it("keeps operations for repeated and cancelling prop edits and clears assignments in order", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* seedRecord(RECORD_ID, INITIAL_MARKDOWN);
        const records = yield* RecordRepo.Service;
        const before = yield* records.getById(RECORD_ID);

        yield* runTestScript(`
        for (let i = 0; i < 2; i++) {
          await api.editRecord("${RECORD_ID}", [
            { kind: "prop.set", propId: "builtin:archived", value: { _tag: "bool", val: true } },
          ]);
        }
        await api.editRecord("${RECORD_ID}", [
          { kind: "prop.set", propId: "temporary", ruleId: "task", value: { _tag: "text", val: "temporary" } },
          { kind: "prop.clear", propId: "temporary", ruleId: "task" },
          { kind: "prop.clear", propId: "builtin:archived" },
        ]);
      `);

        const opRepo = yield* OpRepo.Service;
        const log = yield* OpLog.Service;
        const db = yield* DB.Service;
        expect(yield* opRepo.countPending()).toBe(3);
        expect(yield* log.allVisibleRecordOps(RECORD_ID)).toHaveLength(4);
        expect((yield* records.getById(RECORD_ID)).content).toEqual(before.content);
        expect(
          yield* db.query(
            Query.select(Tables.props.columns).pipe(
              Query.from(Tables.props),
              Query.where(Query.eq(Tables.props.recordId, RECORD_ID)),
            ),
          ),
        ).toEqual([]);
      }),
    );
  });

  it("creates prop-only records with grouped values and can clear them immediately", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* runTestScript(`
        const id = await api.createRecord({ _tag: "note", id: "created-props" }, [
          { kind: "prop.set", propId: "builtin:archived", value: { _tag: "bool", val: true } },
          { kind: "prop.set", propId: "priority", ruleId: "task", value: { _tag: "number", val: 4 } },
        ]);
        const [created] = await api.list({ filter: [{ _tag: "cmp", val: ["id", "=", id] }] });
        if (created.props.groups[0].props[0].value.state.value.val !== 4) throw new Error("created prop visibility");
        await api.editRecord(id, [
          { kind: "prop.clear", propId: "builtin:archived" },
          { kind: "prop.clear", propId: "priority", ruleId: "task" },
        ]);
        const [cleared] = await api.list({ filter: [{ _tag: "cmp", val: ["id", "=", id] }] });
        if (cleared.props.top.length || cleared.props.groups.length) throw new Error("clear visibility");
      `);

        const records = yield* RecordRepo.Service;
        const opRepo = yield* OpRepo.Service;
        const record = yield* records.getById(Model.RecordId.make("created-props"));
        expect(RECORD_SCHEMA.nodeFromJSON(record.content).firstChild?.type.name).toBe("paragraph");
        expect(record.text).toBe("");
        expect(yield* opRepo.find({ filter: { pending: true }, limit: 10 }).exec).toHaveLength(2);
      }),
    );
  });

  it("rolls back mixed batches on self-assignment and scalar/group collisions", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* seedRecord(RECORD_ID, INITIAL_MARKDOWN);
        const records = yield* RecordRepo.Service;
        const opRepo = yield* OpRepo.Service;
        const before = yield* records.getById(RECORD_ID);

        for (const propOps of [
          `{ kind: "prop.set", propId: "temporary", value: { _tag: "bool", val: true } },
         { kind: "prop.set", propId: "${RECORD_ID}", value: { _tag: "bool", val: true } }`,
          `{ kind: "prop.set", propId: "task", value: { _tag: "bool", val: true } },
         { kind: "prop.set", propId: "priority", ruleId: "task", value: { _tag: "number", val: 1 } }`,
        ]) {
          const result = yield* runTestScript(`
          await api.editRecord("${RECORD_ID}", [
            { kind: "body.replace", text: "Alpha", with: "Not saved" },
            { kind: "prop.set", propId: "builtin:date", value: { _tag: "date", val: "2024-02-29" } },
            ${propOps},
          ]);
        `).pipe(Effect.result);

          expect(Result.isFailure(result)).toBe(true);
          expect(yield* records.getById(RECORD_ID)).toEqual(before);
          expect(yield* opRepo.countPending()).toBe(0);
        }
      }),
    );
  });
});

describe("api.downloadFile", () => {
  it("only sends visible file records to the host", async () => {
    await runIntegration(
      Effect.gen(function* () {
        const api = yield* ExecuteApi.makeApi(
          [],
          [{ name: "vocals", filename: "take.wav", recordId: RECORD_ID }],
        );

        const download = vi.fn(() => Effect.void);
        const source = `await api.downloadFile("${RECORD_ID}", "./vocals.wav")`;

        const run = (api: ExecuteApi.HostApi, script: string) => {
          return ExecuteScript.run(script, "download.js", api, download);
        };

        yield* run(api, 'await api.createRecord({ _tag: "file", upload: "vocals" })');

        const hidden = yield* ExecuteApi.makeApi([
          Model.makeTargetFilterExpr.cmp({ val: ["_tag", "=", "note"] }),
        ]);

        yield* Effect.flip(run(hidden, source));
        yield* run(api, 'await api.createRecord({ _tag: "note", id: "note" })');
        yield* Effect.flip(run(api, 'await api.downloadFile("note", "./note")'));
        expect(download).not.toHaveBeenCalled();

        yield* run(api, source);
        expect(download).toHaveBeenCalledExactlyOnceWith(RECORD_ID, "./vocals.wav");
      }),
    );
  });
});

describe("ExecuteApi.createRecord", () => {
  it("uses named uploads and preserves an explicit heading", async () => {
    await runIntegration(
      Effect.gen(function* () {
        const mix = Model.RecordId.make("mix");

        const api = yield* ExecuteApi.makeApi(
          [],
          [
            { name: "mix", filename: "export.mp3", recordId: mix },
            { name: "vocals", filename: "Take 1.wav", recordId: RECORD_ID },
          ],
        );

        const source = dedent`
          await api.createRecord({ _tag: "file", upload: "vocals" });
          await api.createRecord({ _tag: "file", upload: "mix" }, [
            { kind: "body.append", markdown: "# Final mix" },
          ]);
        `;

        yield* ExecuteScript.run(source, "upload.js", api, NodeTestRuntime.unexpectedDownload);

        const records = yield* RecordRepo.Service;
        const log = yield* OpLog.Service;
        expect((yield* records.getById(RECORD_ID)).title).toBe("Take 1");
        expect((yield* records.getById(mix)).title).toBe("Final mix");
        expect((yield* log.allVisibleRecordOps(RECORD_ID)).map((op) => op._tag)).toEqual([
          "upload",
        ]);
      }),
    );
  });

  it("creates a supplied ID with ordered appends and builtin:date in one operation, then allows editing", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* runTestScript(dedent`
          const id = await api.createRecord({ _tag: "note", id: "created-record" }, [
            { kind: "prop.set", propId: "builtin:date", value: { _tag: "date", val: "2025-01-01" } },
            { kind: "body.append", markdown: "# Created" },
            { kind: "body.append", markdown: "See [Target](manotes://record/target)." },
            { kind: "prop.set", propId: "builtin:date", value: { _tag: "date", val: "2024-02-29" } },
          ]);
          if (id !== "created-record") throw new Error("unexpected ID");
          await api.editRecord(id, [{ kind: "body.append", markdown: "Next." }]);
        `);
        const recordRepo = yield* RecordRepo.Service;
        const opRepo = yield* OpRepo.Service;
        const log = yield* OpLog.Service;
        const record = yield* recordRepo.getById(Model.RecordId.make("created-record"));
        expect(record.title).toBe("Created");
        expect(record.date).toBe("2024-02-29");
        const markdown = "# Created\n\nSee [target](manotes://record/target).\n\nNext.\n";
        expect(markdownFromContent(record.content)).toBe(markdown);
        const updates = yield* log.allVisibleRecordOps(record.id);
        expect(markdownAfterReplay(updates.map((edit) => edit.payload))).toBe(markdown);
        expect(yield* opRepo.find({ filter: { pending: true }, limit: 10 }).exec).toHaveLength(2);
      }),
    );
  });

  it("generates distinct IDs and persists empty and date-only records", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* runTestScript(dedent`
          const first = await api.createRecord({ _tag: "note" }, []);
          const second = await api.createRecord({ _tag: "note" }, [
            { kind: "prop.set", propId: "builtin:date", value: { _tag: "date", val: "2024-02-29" } },
          ]);
          if (!first || !second || first === second) throw new Error("invalid generated IDs");
          await api.editRecord(first, [{ kind: "body.append", markdown: "Generated." }]);
        `);
        const recordRepo = yield* RecordRepo.Service;
        const records = yield* recordRepo.findAllNotes().exec;
        expect(records).toHaveLength(2);
        const dated = records.find((record) => record.date === "2024-02-29");
        expect(dated).toBeDefined();
        expect(RECORD_SCHEMA.nodeFromJSON(dated!.content).textContent).toBe("");
        const generated = records.find((record) => record.id !== dated!.id);
        expect(markdownFromContent(generated!.content)).toBe("Generated.\n");
        expect(generated!.date).toBe(toLocalDateString(generated!.createdAt));
      }),
    );
  });

  it("rejects empty IDs, replacement actions, and invalid dates without saving", async () => {
    await runIntegration(
      Effect.gen(function* () {
        for (const call of [
          'api.createRecord({ _tag: "file", upload: "missing" })',
          'api.createRecord({ _tag: "note", id: "" }, [])',
          'api.createRecord({ _tag: "note", id: "invalid" }, [{ kind: "body.replace", text: "", with: "no" }])',
          'api.createRecord({ _tag: "note", id: "invalid" }, [{ kind: "body.append", markdown: "Not saved" }, { kind: "prop.set", propId: "builtin:date", value: { _tag: "date", val: "2025-02-29" } }])',
        ]) {
          const result = yield* runTestScript(`await ${call};`).pipe(Effect.result);

          expect(Result.isFailure(result)).toBe(true);
        }

        const recordRepo = yield* RecordRepo.Service;
        const opRepo = yield* OpRepo.Service;
        expect(yield* recordRepo.findAllNotes().exec).toEqual([]);
        expect(yield* opRepo.countPending()).toBe(0);
      }),
    );
  });

  it("rejects existing IDs, including records with only unmaterialized edits", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* seedRecord(RECORD_ID, INITIAL_MARKDOWN);
        const recordRepo = yield* RecordRepo.Service;
        const opRepo = yield* OpRepo.Service;
        const log = yield* OpLog.Service;
        const writer = yield* OpLogWriter.Service;
        const before = yield* recordRepo.getById(RECORD_ID);
        yield* writer.edit({
          recordId: Model.RecordId.make("unmaterialized"),
          payload: fullUpdateFromMarkdown("Existing."),
          createdAt: yield* DateTime.now,
        });

        for (const id of [RECORD_ID, "unmaterialized"]) {
          const result = yield* runTestScript(dedent`
            await api.createRecord({ _tag: "note", id: "${id}" }, [{ kind: "body.append", markdown: "Never saved." }]);
          `).pipe(Effect.result);

          expect(Result.isFailure(result)).toBe(true);

          if (Result.isFailure(result)) {
            expect(String(result.failure)).toContain(`Record already exists: ${id}`);
          }
        }

        expect(yield* recordRepo.getById(RECORD_ID)).toEqual(before);
        expect(yield* opRepo.countPending()).toBe(1);
        expect(yield* log.allVisibleRecordOps(Model.RecordId.make("unmaterialized"))).toHaveLength(
          1,
        );
      }),
    );
  });

  it("fails the run when concurrent creations use the same ID even with allSettled", async () => {
    await runIntegration(
      Effect.gen(function* () {
        const failure = yield* runTestScript(dedent`
          await Promise.allSettled([
            api.createRecord({ _tag: "note", id: "same-id" }, [{ kind: "body.append", markdown: "First." }]),
            api.createRecord({ _tag: "note", id: "same-id" }, [{ kind: "body.append", markdown: "Second." }]),
          ]);
        `).pipe(Effect.flip);

        expect(failure).toMatchObject({
          message: expect.stringContaining("Record already exists: same-id"),
        });
        // This fixture writes directly to the local log, before branch publication.
        const recordRepo = yield* RecordRepo.Service;
        const opRepo = yield* OpRepo.Service;
        expect(yield* recordRepo.findAllNotes().exec).toHaveLength(1);
        expect(yield* opRepo.countPending()).toBe(1);
      }),
    );
  });

  it("reads a saved view and its filtered property values", async () => {
    await runIntegration(
      Effect.gen(function* () {
        const markdown = "# Tasks\n\n```view\nfunction transform(rows) { return rows }\n```";
        yield* runTestScript(`
          await api.createRecord({
            _tag: "preset",
            preset_filter: [{ _tag: "cmp", val: ["_tag", "=", "note"] }],
          }, [{ kind: "body.append", markdown: ${JSON.stringify(markdown)} }]);
          await api.createRecord({ _tag: "note", id: "task" }, [
            { kind: "body.append", markdown: "# Plan" },
            { kind: "prop.set", propId: "builtin:date", value: { _tag: "date", val: "2026-01-01" } },
            { kind: "prop.set", propId: "priority", ruleId: "task", value: { _tag: "number", val: 4 } }
          ]);
          await api.createRecord({ _tag: "note", id: "earlier" }, [
            { kind: "prop.set", propId: "builtin:date", value: { _tag: "date", val: "2025-12-31" } }
          ]);
        `);
        const presets = yield* PresetRecordRepo.Service.make;
        const [preset] = yield* presets.listDefs().exec;

        if (!preset) throw new Error("Missing preset");
        expect(preset.preset_view).toBe("function transform(rows) { return rows }");
        const records = yield* RecordRepo.Service;
        const rows = yield* records.listViewRecords(preset.preset_filter, {}).exec;
        expect(rows.map((row) => row.id)).toEqual(["task", "earlier"]);
        expect(rows[0]).toEqual({
          id: "task",
          title: "Plan",
          props: expect.arrayContaining([
            {
              path: ["task"],
              propId: "priority",
              value: Model.PropValue.cases.number.make({ val: 4 }),
            },
            {
              path: [],
              propId: "builtin:date",
              value: Model.PropValue.cases.date.make({ val: "2026-01-01" }),
            },
          ]),
        });
      }),
    );
  });

  it("creates and edits preset records and exposes preset_default in CliList", async () => {
    await runIntegration(
      Effect.gen(function* () {
        const log = yield* OpLog.Service;

        yield* runTestScript(dedent`
          const id = await api.createRecord(
            {
              _tag: "preset",
              id: "inbox",
              preset_filter: [{ _tag: "cmp", val: ["_tag", "=", "note"] }],
              preset_default: true,
            },
            [{ kind: "body.append", markdown: "# Inbox" }],
          );
          const [created] = await api.list({ filter: [{ _tag: "cmp", val: ["id", "=", id] }] });
          if (created._tag !== "preset" || created.preset_default !== true || created.preset_filter.length !== 1) {
            throw new Error("unexpected created preset");
          }
          await api.editRecord(id, [
            { kind: "preset_filter.set", value: [] },
            { kind: "preset_default.set", value: false },
          ]);
          const [edited] = await api.list({ filter: [{ _tag: "cmp", val: ["id", "=", id] }] });
          if (edited._tag !== "preset" || edited.preset_default !== false || edited.preset_filter.length !== 0) {
            throw new Error("unexpected edited preset");
          }
          // Repeated attr op still writes an edit.
          await api.editRecord(id, [{ kind: "preset_default.set", value: false }]);
        `);

        const updates = yield* log.allVisibleRecordOps(Model.RecordId.make("inbox"));
        expect(updates).toHaveLength(3);
        const doc = replay(updates.map((edit) => edit.payload));

        try {
          const saved = yield* YSchema.exportLoose(RecordDoc.fromDoc({ doc }).attrs);
          expect(saved._tag).toBe("preset");
          expect(saved).toMatchObject({
            preset_filter: [],
          });
          expect(saved).not.toHaveProperty("preset_default");
        } finally {
          doc.destroy();
        }
      }),
    );
  });

  it("creates and edits prop definitions across all value types and enum options", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* seedRecord(RECORD_ID, "# Target note");

        yield* runTestScript(dedent`
          await api.createRecord(
            { _tag: "prop", id: "p-text", prop_type: "text", prop_default: { _tag: "text", val: "hi" } },
            [{ kind: "body.append", markdown: "# Caption" }],
          );
          await api.createRecord(
            { _tag: "prop", id: "p-num", prop_type: "number" },
            [{ kind: "body.append", markdown: "# Score" }],
          );
          await api.createRecord(
            { _tag: "prop", id: "p-bool", prop_type: "bool", prop_default: { _tag: "bool", val: true } },
            [{ kind: "body.append", markdown: "# Done" }],
          );
          await api.createRecord(
            {
              _tag: "prop",
              id: "p-date",
              prop_type: "date",
              prop_default: { _tag: "date", val: "2026-12-07" },
            },
            [{ kind: "body.append", markdown: "# Due" }],
          );
          await api.createRecord(
            { _tag: "prop", id: "p-enum", prop_type: "enum" },
            [{ kind: "body.append", markdown: "# Status" }],
          );
          await api.createRecord(
            { _tag: "owned", id: "opt-open", owned_type: "enum_option", owned_parent: "p-enum" },
            [{ kind: "body.append", markdown: "# Open" }],
          );
          await api.createRecord(
            {
              _tag: "prop",
              id: "p-link",
              prop_type: "link",
              prop_default: { _tag: "link", val: "${RECORD_ID}" },
              prop_targets: [{ _tag: "cmp", val: ["_tag", "=", "note"] }],
            },
            [{ kind: "body.append", markdown: "# Related" }],
          );

          await api.editRecord("p-num", [
            { kind: "prop_default.set", value: { _tag: "number", val: 5 } },
          ]);
          await api.editRecord("p-text", [
            { kind: "prop_default.clear" },
            { kind: "prop_type.set", value: "link" },
            { kind: "prop_targets.set", value: [{ _tag: "cmp", val: ["id", "=", "${RECORD_ID}"] }] },
          ]);
          await api.editRecord("p-link", [
            { kind: "prop_targets.clear" },
          ]);
        `);

        const items = yield* CliList.list();
        const byId = (id: string) => items.find((item) => item.id === id);

        expect(byId("p-num")?._tag).toBe("prop");
        expect(byId("p-num")).toMatchObject({
          prop_type: "number",
          prop_default: {
            state: Attrs.ValueState.Valid({
              value: Model.PropValue.cases.number.make({ val: 5 }),
            }),
          },
        });
        expect(byId("p-bool")?._tag).toBe("prop");
        expect(byId("p-bool")).toMatchObject({
          prop_type: "bool",
          prop_default: {
            state: Attrs.ValueState.Valid({
              value: Model.PropValue.cases.bool.make({ val: true }),
            }),
          },
        });
        expect(byId("p-date")?._tag).toBe("prop");
        expect(byId("p-date")).toMatchObject({
          prop_type: "date",
          prop_default: {
            state: Attrs.ValueState.Valid({
              value: Model.PropValue.cases.date.make({ val: "2026-12-07" }),
            }),
            label: "2026-12-07",
          },
        });
        expect(byId("p-text")?._tag).toBe("prop");
        expect(byId("p-text")).toMatchObject({
          prop_type: "link",
          prop_default: { state: Attrs.ValueState.Unset(), label: null },
          prop_targets: [Model.makeTargetFilterExpr.cmp({ val: ["id", "=", RECORD_ID] })],
        });
        expect(byId("p-link")?._tag).toBe("prop");
        expect(byId("p-link")).toMatchObject({
          prop_type: "link",
          prop_targets: null,
        });
        expect(byId("opt-open")?._tag).toBe("owned");
        expect(byId("opt-open")).toMatchObject({
          owned_type: "enum_option",
          owned_parent: Model.RecordId.make("p-enum"),
        });
      }),
    );
  });

  it("creates and edits rule records with storage, targets, and expectations", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* runTestScript(dedent`
          await api.createRecord(
            {
              _tag: "rule",
              id: "task-rule",
              rule_targets: [{ _tag: "cmp", val: ["_tag", "=", "note"] }],
              rule_storage: { _tag: "group" },
              rule_expects: {
                status: { _tag: "required" },
                priority: { _tag: "optional" },
              },
            },
            [{ kind: "body.append", markdown: "# Task rule" }],
          );

          await api.editRecord("task-rule", [
            { kind: "rule_storage.set", value: { _tag: "top" } },
            { kind: "rule_targets.set", value: [] },
            { kind: "rule_expects.set", propId: "owner", value: { _tag: "required" } },
            { kind: "rule_expects.clear", propId: "priority" },
          ]);
        `);

        const [rule] = yield* CliList.list({
          filter: [
            Model.makeFilterExpr.cmp({ val: ["id", "=", Model.RecordId.make("task-rule")] }),
          ],
        });

        expect(rule?._tag).toBe("rule");
        expect(rule).toMatchObject({
          rule_storage: Model.RuleStorage.cases.top.make({}),
          rule_targets: [],
          rule_expects: {
            [Model.RecordId.make("status")]: Model.RuleExpectation.cases.required.make({}),
            [Model.RecordId.make("owner")]: Model.RuleExpectation.cases.required.make({}),
          },
        });
      }),
    );
  });

  it("rejects mismatched attr edit ops and rolls back the whole batch", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* seedRecord(RECORD_ID, INITIAL_MARKDOWN);
        yield* runTestScript(dedent`
          await api.createRecord({ _tag: "prop", id: "text-prop", prop_type: "text" }, []);
        `);
        const records = yield* RecordRepo.Service;
        const opRepo = yield* OpRepo.Service;
        const beforeNote = yield* records.getById(RECORD_ID);
        const beforeProp = yield* records.getById(Model.RecordId.make("text-prop"));
        const pendingBefore = yield* opRepo.countPending();

        for (const [targetId, badOp] of [
          [RECORD_ID, { kind: "preset_filter.set", value: [] }],
          [RECORD_ID, { kind: "preset_default.set", value: true }],
          [
            RECORD_ID,
            {
              kind: "prop_default.set",
              value: Model.PropValue.cases.bool.make({ val: true }),
            },
          ],
          [RECORD_ID, { kind: "rule_targets.set", value: [] }],
          ["text-prop", { kind: "prop_targets.set", value: [] }],
          ["text-prop", { kind: "prop_targets.clear" }],
        ] as const) {
          const result = yield* runTestScript(dedent`
            await api.editRecord("${targetId}", [
              { kind: "prop.set", propId: "builtin:date", value: { _tag: "date", val: "2024-02-29" } },
              ${JSON.stringify(badOp)},
            ]);
          `).pipe(Effect.result);

          expect(Result.isFailure(result)).toBe(true);
        }

        expect(yield* records.getById(RECORD_ID)).toEqual(beforeNote);
        expect(yield* records.getById(Model.RecordId.make("text-prop"))).toEqual(beforeProp);
        expect(yield* opRepo.countPending()).toBe(pendingBefore);
      }),
    );
  });
});

describe("ExecuteApi.list", () => {
  it("applies access before limits, including on negated filters and backlink lookups", async () => {
    await runIntegration(
      Effect.gen(function* () {
        const hidden = Model.RecordId.make("hidden");
        yield* seedRecord(RECORD_ID, "See [Secret](manotes://record/hidden).");
        yield* seedRecord(hidden, "# Secret\n\nSee [Plan](manotes://record/record-1).", 2);

        const expr = Model.makeTargetFilterExpr;
        const access = [expr.not({ val: expr.cmp({ val: ["id", "=", hidden] }) })];
        const api = yield* ExecuteApi.makeApi(access);
        const items = yield* api.list({ sort: "updated", limit: 1 });

        expect(items.map((item) => item.id)).toEqual([RECORD_ID]);
        expect(items[0]?.markdown).toContain("[hidden](manotes://record/hidden)");
        expect(JSON.stringify(items)).not.toContain("Secret");

        for (const direction of ["->", "<-"] as const) {
          const filter = [expr.cmp({ val: [["link", direction, hidden], "exists", true] })];
          const linked = yield* api.list({ filter });
          expect(linked.map((item) => item.id)).toEqual([RECORD_ID]);
        }

        const filter = [expr.cmp({ val: ["id", "=", hidden] })];
        expect(yield* api.list({ filter })).toEqual([]);
      }),
    );
  });

  it("keeps properties and rule expectations when Access excludes their definition records", async () => {
    await runIntegration(
      Effect.gen(function* () {
        const attrs = yield* Attrs.Service;
        const required = Model.RuleExpectation.cases.required.make({});
        const salary = Model.RecordId.make("amount");
        const related = Model.RecordId.make("related");
        const rule = Model.RecordId.make("rule");
        const value = Model.PropValue.cases.number.make({ val: 10000 });
        const link = Model.PropValue.cases.link.make({ val: salary });

        yield* seedPropsRecord(salary, "# Salary", (doc) => {
          return attrs.initializeProp({ doc, defaultValue: value });
        });
        yield* seedPropsRecord(related, "# Related", (doc) => {
          return attrs.initializeProp({ doc, defaultValue: link });
        });
        yield* seedPropsRecord(rule, "# Payroll", (doc) => {
          return Effect.gen(function* () {
            yield* attrs.initializeRule({ doc, targets: [] });
            yield* attrs.setRuleStorage({ doc, storage: Model.RuleStorage.cases.group.make({}) });
            yield* attrs.setRuleExpectation({ doc, propId: salary, value: required });
          });
        });
        yield* seedPropsRecord(RECORD_ID, "# Plan", (doc) => {
          return Effect.gen(function* () {
            yield* attrs.setGroupProp({
              doc,
              recordId: RECORD_ID,
              ruleId: rule,
              propId: salary,
              value,
            });
            yield* attrs.setProp({ doc, recordId: RECORD_ID, propId: related, value: link });
          });
        });

        const expr = Model.makeTargetFilterExpr;

        const access = [
          expr.or({
            val: [
              expr.cmp({ val: ["id", "=", related] }),
              expr.cmp({ val: [["prop", salary], "exists", true] }),
            ],
          }),
        ];

        const api = yield* ExecuteApi.makeApi(access);
        const defs = yield* api.listProps();
        expect(defs.map((def) => def.id)).toContain("builtin:date");
        expect(defs.map((def) => def.id)).toContain(related);
        expect(defs.map((def) => def.id)).not.toContain(salary);

        const items = yield* api.list();
        const note = items.find((item) => item.id === RECORD_ID);
        expect(items).toHaveLength(2);
        expect(items.map((item) => item.id)).not.toContain(rule);
        expect(note?.props.groups).toMatchObject([
          {
            ruleId: rule,
            label: "Payroll",
            status: "Matching",
            props: [
              {
                propId: salary,
                label: "Salary",
                expectation: required,
                def: { id: salary, title: "Salary", prop_type: "number", prop_default: value },
                value: { state: Attrs.ValueState.Valid({ value }), label: "10000" },
              },
            ],
          },
        ]);
        expect(note?.props.top).toMatchObject([
          {
            propId: related,
            value: {
              state: Attrs.ValueState.Valid({ value: link }),
              label: "Unavailable record",
            },
          },
        ]);

        // The note has an assignment and the related property inherits the same default.
        const filter = [expr.cmp({ val: [["prop", salary], "=", value] })];
        const matches = yield* api.list({ filter });
        expect(matches).toEqual(items);

        const violations = [Model.makeFilterExpr.cmp({ val: [["rule", rule], "violation", true] })];
        const missing = yield* api.list({ filter: violations });
        expect(missing.map((record) => record.id)).toEqual([related]);
        expect(missing[0]?.props.groups).toMatchObject([
          {
            ruleId: rule,
            props: [
              {
                propId: salary,
                expectation: required,
                value: { state: Attrs.ValueState.Unset() },
              },
            ],
          },
        ]);
      }),
    );
  });

  it("matches exact titles and literal title substrings without searching the body", async () => {
    await runIntegration(
      Effect.gen(function* () {
        yield* seedRecord(Model.RecordId.make("first"), "# Kind");
        yield* seedRecord(Model.RecordId.make("second"), "# Kind", 2);
        yield* seedRecord(Model.RecordId.make("longer"), "# Other kind 50%_!", 3);
        yield* seedRecord(Model.RecordId.make("similar"), "# 50XY!", 4);
        yield* seedRecord(Model.RecordId.make("untitled"), "Kind 50%_!", 5);

        const matches = yield* runTestScript(dedent`
          async function titles(operator, value) {
            const records = await api.list({ filter: [{ _tag: "cmp", val: ["title", operator, value] }] });
            return records.map(record => record.id).sort();
          }
          return {
            exact: await titles("=", "Kind"),
            lowercase: await titles("=", "kind"),
            partial: await titles("contains", "IND"),
            literal: await titles("contains", "50%_!"),
          };
        `);

        expect(matches).toEqual({
          exact: ["first", "second"],
          lowercase: [],
          partial: ["first", "longer", "second"],
          literal: ["longer"],
        });
      }),
    );
  });

  it("uses nested text, link and property filters and resolves labels outside the result", async () => {
    await runIntegration(
      Effect.gen(function* () {
        const project = Model.RecordId.make("project");
        const archived = Model.RecordId.make("archived");
        yield* seedRecord(project, "# Project");
        yield* seedRecord(
          RECORD_ID,
          "# Match\n\nNeedle%_ [Project](manotes://record/project).\n\nLater paragraph.",
          2,
        );
        yield* seedRecord(archived, "Needle%_ [Project](manotes://record/project).", 3);
        yield* seedRecord(
          Model.RecordId.make("other"),
          "NeedleXY [Project](manotes://record/project).",
          4,
        );
        const db = yield* DB.Service;
        yield* db.execute(
          Query.insert(Tables.props).pipe(
            Query.from(
              DB.values(Tables.props, {
                recordId: archived,
                path: [],
                propId: Model.RecordId.make("builtin:archived"),
                value: Model.PropValue.cases.bool.make({ val: true }),
              }),
            ),
          ),
        );
        const opRepo = yield* OpRepo.Service;
        const before = yield* opRepo.countPending();
        const output: unknown[] = [];

        yield* runTestScript(`
        const records = await api.list({ filter: [
          { _tag: "and", val: [
            { _tag: "cmp", val: ["_tag", "=", "note"] },
            { _tag: "or", val: [
              { _tag: "cmp", val: ["body", "contains", "Needle%_"] },
              { _tag: "cmp", val: ["body", "contains", "absent"] },
            ] },
          ] },
          { _tag: "cmp", val: [["link", "->", "project"], "exists", true] },
          { _tag: "cmp", val: [["prop", "builtin:archived"], "=", { _tag: "bool", val: false }] },
        ] });
        text(records);
      `).pipe(
          Effect.provideService(Console.Console, {
            ...console,
            log: (...args) => {
              output.push(...args);
            },
          }),
        );

        expect(output).toHaveLength(1);
        const result = JSON.parse(String(output[0]));
        expect(result).toHaveLength(1);
        expect(result[0]).toMatchObject({
          id: RECORD_ID,
          title: "Match",
          markdown:
            "# Match\n\nNeedle%\\_ [Project](manotes://record/project).\n\nLater paragraph.\n",
          snippets: ["Needle%\\_ [Project](manotes://record/project)."],
          createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
          updatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        });
        expect(result[0]).not.toHaveProperty("content");
        expect(yield* opRepo.countPending()).toBe(before);

        yield* runTestScript(`
        const records = await api.list({ filter: [
          { _tag: "cmp", val: [["link", "<-", "${RECORD_ID}"], "exists", true] },
        ] });
        if (records.length !== 1 || records[0].id !== "project") throw new Error("incoming link filter");
      `);
      }),
    );
  });

  it("reads definitions, rule metadata and UI property states without writing edits", async () => {
    await runIntegration(
      Effect.gen(function* () {
        const attrs = yield* Attrs.Service.make;
        const status = Model.RecordId.make("status");
        const priority = Model.RecordId.make("priority");
        const related = Model.RecordId.make("related");
        const restricted = Model.RecordId.make("restricted");
        const done = Model.RecordId.make("done");
        const allowed = Model.RecordId.make("allowed");
        const task = Model.RecordId.make("task-rule");
        const old = Model.RecordId.make("old-rule");
        const missing = Model.RecordId.make("missing-rule");
        const formerProp = Model.RecordId.make("former-prop");
        const required = Model.RuleExpectation.cases.required.make({});
        const optional = Model.RuleExpectation.cases.optional.make({});
        const targets = [Model.makeTargetFilterExpr.cmp({ val: ["id", "=", RECORD_ID] })];

        yield* seedPropsRecord(status, "# Status", (doc) => {
          return attrs.initializeProp({
            doc,
            defaultValue: Model.PropValue.cases.enum.make({ val: done }),
          });
        });
        yield* seedPropsRecord(priority, "# Priority", (doc) => {
          return attrs.initializeProp({
            doc,
            defaultValue: Model.PropValue.cases.number.make({ val: 2 }),
          });
        });
        yield* seedPropsRecord(done, "# Done", (doc) => {
          return attrs.initializeEnumOption({
            doc,
            enum_parent: status,
          });
        });
        yield* seedPropsRecord(allowed, "Allowed target", () => Effect.void);
        yield* seedPropsRecord(related, "# Related", (doc) => {
          return Effect.gen(function* () {
            yield* attrs.initializeProp({
              doc,
              defaultValue: Model.PropValue.cases.link.make({ val: allowed }),
            });
            yield* attrs.setPropTargets({
              doc,
              targets: [Model.makeTargetFilterExpr.cmp({ val: ["id", "=", allowed] })],
            });
          });
        });
        yield* seedPropsRecord(restricted, "# Restricted", (doc) => {
          return Effect.gen(function* () {
            yield* attrs.initializeProp({
              doc,
              defaultValue: Model.PropValue.cases.link.make({ val: done }),
            });
            yield* attrs.setPropTargets({
              doc,
              targets: [Model.makeTargetFilterExpr.cmp({ val: ["id", "=", done] })],
            });
          });
        });
        yield* seedPropsRecord(task, "# Task", (doc) => {
          return Effect.gen(function* () {
            yield* attrs.initializeRule({ doc, targets });
            yield* attrs.setRuleStorage({
              doc,
              storage: Model.RuleStorage.cases.group.make({}),
            });
            yield* attrs.setRuleExpectation({ doc, propId: priority, value: required });
            yield* attrs.setRuleExpectation({ doc, propId: status, value: optional });
          });
        });
        yield* seedPropsRecord(old, "# Old rule", (doc) => {
          return attrs.initializeRule({
            doc,
            targets: [Model.makeTargetFilterExpr.cmp({ val: ["id", "=", allowed] })],
          });
        });
        yield* seedPropsRecord(missing, "# Former rule", () => Effect.void);
        yield* seedPropsRecord(formerProp, "# Former property", () => Effect.void);
        yield* seedPropsRecord(Model.RecordId.make("empty-rule"), "# Empty group", (doc) => {
          return Effect.gen(function* () {
            yield* attrs.initializeRule({ doc, targets });
            yield* attrs.setRuleStorage({
              doc,
              storage: Model.RuleStorage.cases.group.make({}),
            });
          });
        });
        yield* seedPropsRecord(Model.RecordId.make("top-rule"), "# Top rule", (doc) => {
          return Effect.gen(function* () {
            yield* attrs.initializeRule({ doc, targets });
            yield* attrs.setRuleExpectation({ doc, propId: status, value: required });
          });
        });
        yield* seedPropsRecord(RECORD_ID, "# Match", (doc) => {
          return Effect.gen(function* () {
            yield* attrs.setProp({
              doc,
              recordId: RECORD_ID,
              propId: related,
              value: Model.PropValue.cases.link.make({ val: allowed }),
            });
            yield* attrs.setProp({
              doc,
              recordId: RECORD_ID,
              propId: restricted,
              value: Model.PropValue.cases.link.make({ val: allowed }),
            });
            yield* attrs.setProp({
              doc,
              recordId: RECORD_ID,
              propId: formerProp,
              value: Model.PropValue.cases.bool.make({ val: true }),
            });
            yield* attrs.setGroupProp({
              doc,
              recordId: RECORD_ID,
              ruleId: task,
              propId: priority,
              value: Model.PropValue.cases.text.make({ val: "wrong type" }),
            });
            yield* attrs.setGroupProp({
              doc,
              recordId: RECORD_ID,
              ruleId: old,
              propId: status,
              value: Model.PropValue.cases.enum.make({ val: done }),
            });
            yield* attrs.setGroupProp({
              doc,
              recordId: RECORD_ID,
              ruleId: missing,
              propId: status,
              value: Model.PropValue.cases.enum.make({ val: done }),
            });
          });
        });

        const opRepo = yield* OpRepo.Service;
        const before = yield* opRepo.countPending();
        const api = yield* ExecuteApi.makeApi();
        const defs = yield* api.listProps();
        expect(defs.map((def) => def.id)).toEqual(
          expect.arrayContaining(["builtin:archived", "builtin:date"]),
        );
        expect(defs.find((def) => def.id === priority)).toMatchObject({
          prop_type: "number",
          prop_default: Model.PropValue.cases.number.make({ val: 2 }),
        });

        const items = yield* api.list({
          filter: [
            Model.makeFilterExpr.or({
              val: [RECORD_ID, task, related, done].map((id) => {
                return Model.makeFilterExpr.cmp({ val: ["id", "=", id] });
              }),
            }),
          ],
        });

        const note = items.find((item) => item.id === RECORD_ID);
        expect(note?._tag).toBe("note");
        expect(note?.props.top).toContainEqual(
          expect.objectContaining({
            propId: status,
            expectation: required,
            value: { state: Attrs.ValueState.Unset(), label: null },
          }),
        );
        expect(note?.props.top).toContainEqual(
          expect.objectContaining({
            propId: related,
            value: {
              state: Attrs.ValueState.Valid({
                value: Model.PropValue.cases.link.make({ val: allowed }),
              }),
              label: "Allowed target",
            },
          }),
        );
        expect(note?.props.top).toContainEqual(
          expect.objectContaining({
            propId: restricted,
            value: {
              state: Attrs.ValueState.Invalid({
                value: Model.PropValue.cases.link.make({ val: allowed }),
              }),
              label: "Allowed target",
            },
          }),
        );
        expect(note?.props.top).toContainEqual({
          propId: formerProp,
          label: "Former property",
          def: null,
          expectation: null,
          value: {
            state: Attrs.ValueState.Invalid({
              value: Model.PropValue.cases.bool.make({ val: true }),
            }),
            label: "True",
          },
        });
        expect(note?.props.groups).toEqual([
          expect.objectContaining({ ruleId: missing, label: "Former rule", status: "Unavailable" }),
          expect.objectContaining({ ruleId: old, label: "Old rule", status: "Unmatched" }),
          expect.objectContaining({
            ruleId: task,
            status: "Matching",
            props: [
              expect.objectContaining({
                propId: priority,
                expectation: required,
                value: {
                  state: Attrs.ValueState.Invalid({
                    value: Model.PropValue.cases.text.make({ val: "wrong type" }),
                  }),
                  label: "wrong type",
                },
              }),
              expect.objectContaining({
                propId: status,
                expectation: optional,
                value: { state: Attrs.ValueState.Unset(), label: null },
              }),
            ],
          }),
        ]);
        expect(
          note?.props.groups.find((group) => group.ruleId === old)?.props[0]?.value.label,
        ).toBe("Done");
        expect(items.find((item) => item.id === task)?._tag).toBe("rule");
        expect(items.find((item) => item.id === task)).toMatchObject({
          rule_storage: Model.RuleStorage.cases.group.make({}),
          rule_targets: targets,
          rule_expects: { [priority]: required, [status]: optional },
        });
        expect(items.find((item) => item.id === related)?._tag).toBe("prop");
        expect(items.find((item) => item.id === related)).toMatchObject({
          prop_type: "link",
          prop_default: {
            state: Attrs.ValueState.Valid({
              value: Model.PropValue.cases.link.make({ val: allowed }),
            }),
            label: "Allowed target",
          },
        });
        expect(items.find((item) => item.id === done)?._tag).toBe("owned");
        expect(items.find((item) => item.id === done)).toMatchObject({
          owned_type: "enum_option",
          owned_parent: status,
        });
        expect(yield* opRepo.countPending()).toBe(before);
      }),
    );
  });

  it("sorts before limiting and uses stable date, creation and ID tie-breakers", async () => {
    await runIntegration(
      Effect.gen(function* () {
        const records = yield* RecordRepo.Service;
        const ids = ["b", "a", "c", "d"].map((id) => Model.RecordId.make(id));

        for (const [index, id] of ids.entries()) {
          yield* seedRecord(id, `# ${id}`, index + 1);
          yield* records.updateById(id, {
            createdAt: DateTime.makeUnsafe("2026-11-08T10:00:00.000Z"),
            updatedAt: DateTime.makeUnsafe("2026-11-09T10:00:00.000Z"),
          });
        }

        yield* records.updateById(Model.RecordId.make("c"), {
          createdAt: DateTime.makeUnsafe("2026-11-08T11:00:00.000Z"),
        });
        yield* runTestScript(`
          await api.editRecord("d", [
            { kind: "prop.set", propId: "builtin:date", value: { _tag: "date", val: "2026-11-07" } },
          ]);
        `);
        yield* records.updateById(Model.RecordId.make("d"), {
          updatedAt: DateTime.makeUnsafe("2026-11-10T10:00:00.000Z"),
        });

        yield* runTestScript(`
        const byDate = await api.list();
        if (byDate.map(record => record.id).join() !== "c,a,b,d") throw new Error("date ordering");
        const limited = await api.list({ limit: 2 });
        if (limited.map(record => record.id).join() !== "c,a") throw new Error("limit after sort");
        const byUpdate = await api.list({ sort: "updated" });
        if (byUpdate.map(record => record.id).join() !== "d,a,b,c") throw new Error("updated ordering");
      `);
      }),
    );
  });

  it("catches up unapplied edits and sees creates and edits within the same script", async () => {
    await runIntegration(
      Effect.gen(function* () {
        const opRepo = yield* OpRepo.Service;
        const writer = yield* OpLogWriter.Service;
        yield* writer.edit({
          recordId: RECORD_ID,
          payload: fullUpdateFromMarkdown("# Interrupted\n\nPending body."),
          createdAt: yield* DateTime.now,
        });

        yield* runTestScript(`
        const pending = await api.list();
        if (pending.length !== 1 || pending[0].title !== "Interrupted") throw new Error("catch-up");
        await api.createRecord({ _tag: "note", id: "created" }, [{ kind: "body.append", markdown: "# Created" }]);
        if ((await api.list()).length !== 2) throw new Error("create visibility");
        await api.editRecord("created", [{ kind: "body.replace", text: "Created", with: "Edited" }]);
        const edited = await api.list({ filter: [{ _tag: "cmp", val: ["id", "=", "created"] }] });
        if (edited[0].title !== "Edited") throw new Error("edit visibility");
      `);
        expect(yield* opRepo.countPending()).toBe(3);
      }),
    );
  });

  it("keeps all record kinds by default and preserves Markdown blocks in snippets", async () => {
    await runIntegration(
      Effect.gen(function* () {
        const fixtures = [
          ["empty", ""],
          ["heading", "# Heading"],
          ["code", "# Code\n\n```js\nconst x = 1;\n```\n\nLater."],
          ["list", "# List\n\n- [ ] First\n- Second"],
        ] as const;

        for (const [index, fixture] of fixtures.entries()) {
          const [id, markdown] = fixture;
          yield* seedRecord(Model.RecordId.make(id), markdown, index + 1);
        }

        const records = yield* RecordRepo.Service;
        yield* records.updateAttrs({
          id: Model.RecordId.make("heading"),
          columns: {
            _tag: Model.RecordTag.make("prop"),
            prop_type: null,
            prop_default: null,
            prop_targets: null,
            owned_type: null,
            owned_parent: null,
            rule_storage: null,
            rule_targets: null,
            preset_filter: null,
            preset_default: false,
            attrs_valid: false,
          },
        });
        const all = yield* CliList.list();
        expect(all).toHaveLength(4);
        expect(all.find(({ id }) => id === "empty")?.snippets).toEqual([]);
        expect(all.find(({ id }) => id === "heading")?.snippets).toEqual([]);
        expect(all.find(({ id }) => id === "code")?.snippets).toEqual(["```js\nconst x = 1;\n```"]);
        expect(all.find(({ id }) => id === "list")?.snippets).toEqual(["- [ ] First"]);

        const filtered = yield* CliList.list({
          filter: [Model.makeFilterExpr.cmp({ val: ["_tag", "=", "prop"] })],
        });

        expect(filtered.map(({ id }) => id)).toEqual(["heading"]);
      }),
    );
  });
});

describe("ExecuteScript.run with ExecuteApi", () => {
  it("rejects module exports instead of executing them on the host", async () => {
    await expect(runIntegration(runTestScript("export const edit = true;\n"))).rejects.toThrow(
      /Exports aren't available/i,
    );
  });
});

function runTestScript(source: string) {
  return Effect.gen(function* () {
    const api = yield* ExecuteApi.makeApi();

    return yield* ExecuteScript.run(source, "edit.js", api, NodeTestRuntime.unexpectedDownload);
  });
}

function seedRecord(recordId: Model.RecordId, markdown: string, commitSeq = 1) {
  const update = fullUpdateFromMarkdown(markdown);

  return Effect.gen(function* () {
    const opRepo = yield* OpRepo.Service;
    const writer = yield* OpLogWriter.Service;
    const materializer = yield* Materializer.Service;

    const edit = yield* writer.edit({
      recordId,
      payload: update,
      createdAt: yield* DateTime.now,
    });

    yield* opRepo.markCommitted({ opId: edit.id, commitSeq });
    yield* materializer.materializeRecordUpTo({ recordId, upToLocalSeq: edit.localSeq });

    return { localSeq: edit.localSeq, update };
  });
}

const seedPropsRecord = Effect.fn("ExecuteApiTest.seedPropsRecord")(function* (
  recordId: Model.RecordId,
  markdown: string,
  configure: (doc: Y.Doc) => Effect.Effect<void, unknown>,
) {
  const doc = yield* Effect.acquireRelease(
    Effect.sync(() => new Y.Doc()),
    (doc) => Effect.sync(() => doc.destroy()),
  );

  Y.applyUpdate(doc, fullUpdateFromMarkdown(markdown));
  yield* configure(doc);
  const writer = yield* OpLogWriter.Service;
  const materializer = yield* Materializer.Service;

  const edit = yield* writer.edit({
    recordId,
    payload: Y.encodeStateAsUpdate(doc),
    createdAt: yield* DateTime.now,
  });

  yield* materializer.materializeRecordUpTo({ recordId, upToLocalSeq: edit.localSeq });
}, Effect.scoped);

function fullUpdateFromMarkdown(markdown: string): Uint8Array<ArrayBufferLike> {
  const yDoc = prosemirrorJSONToYDoc(
    RECORD_SCHEMA,
    MdParse.parse(markdown).toJSON(),
    PROSEMIRROR_XML_FRAGMENT_KEY,
  );

  try {
    return Y.encodeStateAsUpdate(yDoc);
  } finally {
    yDoc.destroy();
  }
}

function deltaFromMarkdown(
  baseUpdate: Uint8Array<ArrayBufferLike>,
  markdown: string,
): Uint8Array<ArrayBufferLike> {
  const yDoc = new Y.Doc();

  try {
    Y.applyUpdate(yDoc, baseUpdate);
    const fragment = getProsemirrorXmlFragment(yDoc);
    const { meta } = initProseMirrorDoc(fragment, RECORD_SCHEMA);
    const stateVector = Y.encodeStateVector(yDoc);
    updateYFragment(yDoc, fragment, MdParse.parse(markdown), meta);

    return Y.encodeStateAsUpdate(yDoc, stateVector);
  } finally {
    yDoc.destroy();
  }
}

function markdownAfterReplay(updates: ReadonlyArray<Uint8Array<ArrayBufferLike>>): string {
  const yDoc = replay(updates);

  try {
    return MdSerialize.serialize(
      initProseMirrorDoc(getProsemirrorXmlFragment(yDoc), RECORD_SCHEMA).doc,
    );
  } finally {
    yDoc.destroy();
  }
}

function stateVectorAfterReplay(
  updates: ReadonlyArray<Uint8Array<ArrayBufferLike>>,
): ReadonlyArray<number> {
  const yDoc = replay(updates);

  try {
    return Array.from(Y.encodeStateVector(yDoc));
  } finally {
    yDoc.destroy();
  }
}

function replay(updates: ReadonlyArray<Uint8Array<ArrayBufferLike>>): Y.Doc {
  const yDoc = new Y.Doc();

  for (const update of updates) Y.applyUpdate(yDoc, update);

  return yDoc;
}

function markdownFromContent(content: UnknownNodeJSON): string {
  return MdSerialize.serialize(RECORD_SCHEMA.nodeFromJSON(content));
}

function requireSnapshot(update: Uint8Array<ArrayBufferLike> | null): Uint8Array<ArrayBufferLike> {
  if (update === null) throw new Error("Expected a materialized Yjs snapshot");

  return update;
}

async function runIntegration(
  program: Effect.Effect<void, unknown, RuntimeServices>,
): Promise<void> {
  await withTempWorkspace(async (workspace) => {
    const configLayer = Layer.succeed(
      DB.Config,
      DB.Config.of({
        localGraphId: "test-graph",
        databasePath: path.join(workspace, "db.sqlite"),
        oplogDatabasePath: path.join(workspace, "oplog.sqlite"),
      }),
    );

    await Effect.runPromise(
      program.pipe(
        Effect.provide(NodeTestRuntime.runtimeLayer),
        Effect.provide(configLayer),
        Effect.provide(NodeServices.layer),
        Effect.provide(NodeCrypto.layer),
        Effect.provide(Reactivity.layer),
        Effect.scoped,
      ),
    );
  });
}

async function withTempWorkspace<A>(use: (workspace: string) => Promise<A>): Promise<A> {
  const workspace = await mkdtemp(path.join(tmpdir(), "manotes-execute-api-"));

  try {
    return await use(workspace);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}
