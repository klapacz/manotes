import * as Model from "@manotes/model";
import { Query } from "effect-qb";
import { NodeCrypto, NodeServices } from "@effect/platform-node";
import { Attrs } from "@manotes/shared/attrs.service";
import { PropDef } from "@manotes/shared/prop-def.service";
import { PropRecordRepo } from "@manotes/shared/prop-record.repo";
import { BuiltinAttrs } from "@manotes/shared/builtin-attrs";
import { EnumOptionRepo } from "@manotes/shared/enum-option.repo";
import { DB } from "@manotes/shared/db.service";
import { Tables } from "@manotes/shared/db.tables";
import { OpLogWriter } from "@manotes/shared/op-log-writer.service";
import { OpLog } from "@manotes/shared/op-log.service";
import { GraphSyncContext } from "@manotes/shared/graph-sync/context";
import { GraphSyncEncryption } from "@manotes/shared/graph-sync/encryption/service";
import { GraphSyncOpLog } from "@manotes/shared/graph-sync/op-log.service";
import { Materializer } from "@manotes/shared/materializer.service";
import { RecordRepo } from "@manotes/shared/record.repo";
import { RecordDoc } from "@manotes/shared/record/doc";
import { ProsemirrorEncode } from "@manotes/shared/prosemirror/encode";
import { Filters } from "@manotes/shared/record/filters";
import { YSchema } from "@manotes/shared/y-schema";
import {
  DateTime,
  Effect,
  Layer,
  Option,
  Scope,
  Stream,
  Record,
  Match,
  Predicate,
  Schema,
  SchemaIssue,
} from "effect";
import { Reactivity } from "effect/reactivity";
import { assert, describe, expect, it } from "vite-plus/test";
import * as Y from "yjs";
import { NodeTestRuntime } from "./node-runtime";

const createdAt = DateTime.makeUnsafe("2026-10-11T09:00:00Z");

describe("Archived builtin", () => {
  it("lists active enum options for one parent while preserving archived and untitled options", async () => {
    await run(
      Effect.gen(function* () {
        const device = yield* makeDevice();
        yield* Effect.gen(function* () {
          const attrs = yield* Attrs.Service;
          const writer = yield* OpLogWriter.Service;
          const materializer = yield* Materializer.Service;
          const options = yield* EnumOptionRepo.Service;
          const records = yield* RecordRepo.Service;
          const parent = Model.RecordId.make("priority");

          for (const input of [
            { id: "high", parent, archived: false },
            { id: "untitled", parent, archived: false },
            { id: "old", parent, archived: true },
            { id: "other", parent: Model.RecordId.make("status"), archived: false },
          ]) {
            const { doc } = yield* Effect.acquireRelease(
              Effect.sync(() => RecordDoc.make()),
              ({ doc }) => Effect.sync(() => doc.destroy()),
            );

            yield* attrs.initializeEnumOption({ doc, enum_parent: input.parent });
            ProsemirrorEncode.initializeDocument({
              doc,
              content:
                input.id === "untitled"
                  ? [{ type: "paragraph" }]
                  : [
                      {
                        type: "heading",
                        attrs: { level: 1 },
                        content: [{ type: "text", text: input.id }],
                      },
                    ],
            });

            if (input.archived) {
              yield* attrs.setProp({
                doc,
                recordId: Model.RecordId.make(input.id),
                propId: BuiltinAttrs.archivedId,
                value: Model.PropValue.cases.bool.make({ val: true }),
              });
            }

            for (const ruleId of ["first", "second"]) {
              yield* attrs.setGroupProp({
                doc,
                recordId: Model.RecordId.make(input.id),
                ruleId: Model.RecordId.make(ruleId),
                propId: BuiltinAttrs.archivedId,
                value: Model.PropValue.cases.bool.make({ val: input.archived }),
              });
            }

            yield* writer.edit({
              recordId: Model.RecordId.make(input.id),
              createdAt,
              payload: Y.encodeStateAsUpdate(doc),
            });
          }

          yield* materializer.catchUp();

          const rows = yield* options.listOptions({ enum_parent: parent }).exec;

          expect(rows.map(({ id }) => id).toSorted()).toEqual(["high", "untitled"]);

          const type = Filters.enumOptions.make(parent);

          const list = (props: Readonly<Record<string, Model.PropValue>>) => {
            return records
              .listStreamRecords({
                filter: [type, ...propertyComparisons(props)],
                sort: "updated",
              })
              .exec.pipe(Effect.map((rows) => rows.map(({ id }) => id).toSorted()));
          };

          expect(
            yield* list({ [BuiltinAttrs.archivedId]: BuiltinAttrs.archived.prop_default }),
          ).toEqual(["high", "untitled"]);
          expect(yield* list({})).toEqual(["high", "old", "untitled"]);
          expect(yield* records.findAllNotes().exec).toEqual([]);
        }).pipe(
          Effect.provide(Attrs.Service.layer),
          Effect.provide(EnumOptionRepo.Service.layer),
          Effect.provideContext(device),
        );
      }),
    );
  });

  it("lists properties independently of their title and excludes them from records and pages", async () => {
    await run(
      Effect.gen(function* () {
        const device = yield* makeDevice();
        yield* Effect.gen(function* () {
          const attrs = yield* Attrs.Service;
          const writer = yield* OpLogWriter.Service;
          const materializer = yield* Materializer.Service;
          const records = yield* RecordRepo.Service;

          const { doc } = yield* Effect.acquireRelease(
            Effect.sync(() => RecordDoc.make()),
            ({ doc }) => Effect.sync(() => doc.destroy()),
          );

          yield* attrs.initializeProp({
            doc,
            defaultValue: Model.PropValue.cases.bool.make({ val: false }),
          });
          ProsemirrorEncode.initializeDocument({ doc, content: [{ type: "paragraph" }] });
          yield* writer.edit({
            recordId: Model.RecordId.make("untitled-prop"),
            createdAt,
            payload: Y.encodeStateAsUpdate(doc),
          });
          yield* materializer.catchUp();

          expect((yield* records.getById(Model.RecordId.make("untitled-prop"))).title).toBeNull();

          const properties = yield* records.listStreamRecords({
            filter: [Model.makeFilterExpr.cmp({ val: ["_tag", "=", "prop"] })],
            sort: "updated",
          }).exec;

          expect(properties.map(({ id }) => id)).toEqual(["untitled-prop"]);

          for (const titleExists of [false, true]) {
            expect(
              yield* records.listStreamRecords({
                filter: [
                  Model.makeFilterExpr.cmp({ val: ["_tag", "=", "note"] }),
                  Model.makeFilterExpr.cmp({ val: ["title", "exists", titleExists] }),
                ],
                sort: "date",
              }).exec,
            ).toEqual([]);
          }
        }).pipe(Effect.provide(Attrs.Service.layer), Effect.provideContext(device));
      }),
    );
  });

  it("blocks using invalid definitions until their default is corrected", async () => {
    await run(
      Effect.gen(function* () {
        const device = yield* makeDevice();
        yield* Effect.gen(function* () {
          const attrs = yield* Attrs.Service;
          const writer = yield* OpLogWriter.Service;
          const materializer = yield* Materializer.Service;
          const records = yield* RecordRepo.Service;
          const definitions = yield* PropRecordRepo.Service;

          const makeDoc = () => {
            return Effect.acquireRelease(
              Effect.sync(() => RecordDoc.make()),
              ({ doc }) => Effect.sync(() => doc.destroy()),
            );
          };

          const save = (id: Model.RecordId, doc: Y.Doc) => {
            return writer
              .edit({
                recordId: id,
                createdAt,
                payload: Y.encodeStateAsUpdate(doc),
              })
              .pipe(Effect.andThen(materializer.catchUp()));
          };

          const propId = Model.RecordId.make("hours");
          const prop = yield* makeDoc();
          yield* attrs.initializeProp({
            doc: prop.doc,
            defaultValue: Model.PropValue.cases.bool.make({ val: false }),
          });
          yield* save(propId, prop.doc);

          for (const [id, value] of [
            ["unset", undefined],
            ["old-value", Model.PropValue.cases.bool.make({ val: false })],
            ["number", Model.PropValue.cases.number.make({ val: 7.5 })],
          ] as const) {
            const record = yield* makeDoc();
            const recordId = Model.RecordId.make(id);

            if (value !== undefined) {
              yield* attrs.setProp({ doc: record.doc, recordId, propId, value });
            }

            yield* save(recordId, record.doc);
          }

          yield* attrs.setPropType({ doc: prop.doc, type: "number" });
          yield* save(propId, prop.doc);
          const db = yield* DB.Service;

          const stored = (yield* db.query(
            Query.select(Tables.records.columns).pipe(Query.from(Tables.records)),
          )).find((row) => row.id === propId);

          expect(stored?.attrs_valid).toBe(false);
          expect(stored?.prop_default).toEqual(Model.PropValue.cases.bool.make({ val: false }));

          const defs = yield* definitions.listDefs().exec;

          expect(defs).toEqual([]);

          const properties = yield* records.listStreamRecords({
            filter: [Model.makeFilterExpr.cmp({ val: ["_tag", "=", "prop"] })],
            sort: "updated",
          }).exec;

          expect(properties.map(({ id }) => id)).toContain(propId);

          const ids = (val: number) => {
            return Effect.gen(function* () {
              const rows = yield* records.listStreamRecords({
                filter: [
                  Model.makeFilterExpr.cmp({ val: ["_tag", "=", "note"] }),
                  Model.makeFilterExpr.cmp({ val: ["title", "exists", false] }),
                  ...propertyComparisons({
                    [propId]: Model.PropValue.cases.number.make({ val }),
                  }),
                ],
                sort: "date",
              }).exec;

              return rows.map(({ id }) => id).toSorted();
            });
          };

          expect(yield* ids(0)).toEqual([]);
          expect(yield* ids(7.5)).toEqual([]);
          yield* attrs.setPropDefault({
            doc: prop.doc,
            value: Model.PropValue.cases.number.make({ val: 7.5 }),
          });
          yield* save(propId, prop.doc);
          expect(yield* definitions.listDefs().exec).toMatchObject([
            {
              id: propId,
              prop_type: "number",
              prop_default: Model.PropValue.cases.number.make({ val: 7.5 }),
            },
          ]);
          expect(yield* ids(0)).toEqual([]);
          expect(yield* ids(7.5)).toEqual(["number", "unset"]);

          const rows = yield* records.listStreamRecords({
            filter: [
              Model.makeFilterExpr.cmp({ val: ["_tag", "=", "note"] }),
              Model.makeFilterExpr.cmp({ val: ["title", "exists", false] }),
              ...propertyComparisons({
                [propId]: Model.PropValue.cases.number.make({ val: 7.5 }),
                [Model.RecordId.make("missing")]: Model.PropValue.cases.bool.make({
                  val: true,
                }),
              }),
            ],
            sort: "date",
          }).exec;

          expect(rows.map(({ id }) => id).toSorted()).toEqual([]);
        }).pipe(
          Effect.provide(Attrs.Service.layer),
          Effect.provide(PropRecordRepo.Service.layer),
          Effect.provideContext(device),
        );
      }),
    );
  });

  it("filters tagged values and reacts to assignments and definition defaults", async () => {
    await run(
      Effect.gen(function* () {
        const device = yield* makeDevice();
        yield* Effect.gen(function* () {
          const attrs = yield* Attrs.Service;
          const writer = yield* OpLogWriter.Service;
          const materializer = yield* Materializer.Service;
          const records = yield* RecordRepo.Service;

          const makeDoc = () => {
            return Effect.acquireRelease(
              Effect.sync(() => RecordDoc.make()),
              ({ doc }) => Effect.sync(() => doc.destroy()),
            );
          };

          const save = (id: Model.RecordId, doc: Y.Doc) => {
            return writer
              .edit({
                recordId: id,
                createdAt,
                payload: Y.encodeStateAsUpdate(doc),
              })
              .pipe(Effect.andThen(materializer.catchUp()));
          };

          const flagId = Model.RecordId.make("flag");
          const flag = yield* makeDoc();
          yield* attrs.initializeProp({
            doc: flag.doc,
            defaultValue: Model.PropValue.cases.bool.make({ val: true }),
          });
          yield* save(flagId, flag.doc);

          for (const [id, value] of [
            ["unset", undefined],
            ["false", Model.PropValue.cases.bool.make({ val: false })],
            ["true", Model.PropValue.cases.bool.make({ val: true })],
            ["wrong-kind", Model.PropValue.cases.text.make({ val: "false" })],
          ] as const) {
            const record = yield* makeDoc();
            const recordId = Model.RecordId.make(id);

            if (value !== undefined) {
              yield* attrs.setProp({
                doc: record.doc,
                recordId,
                propId: BuiltinAttrs.archivedId,
                value,
              });
            }

            yield* save(recordId, record.doc);
          }

          const ids = (props: Readonly<Record<string, Model.PropValue>>) => {
            return Effect.gen(function* () {
              const rows = yield* records.listStreamRecords({
                filter: [
                  Model.makeFilterExpr.cmp({ val: ["_tag", "=", "note"] }),
                  Model.makeFilterExpr.cmp({ val: ["title", "exists", false] }),
                  ...propertyComparisons(props),
                ],
                sort: "date",
              }).exec;

              return rows.map(({ id }) => id).toSorted();
            });
          };

          const defaultProps = { [BuiltinAttrs.archivedId]: BuiltinAttrs.archived.prop_default };
          expect(yield* ids(defaultProps)).toEqual(["false", "unset"]);
          expect(
            yield* ids({
              [BuiltinAttrs.archivedId]: Model.PropValue.cases.bool.make({ val: true }),
            }),
          ).toEqual(["true"]);
          expect(yield* ids({})).toEqual(["false", "true", "unset", "wrong-kind"]);
          expect(
            yield* ids({
              ...defaultProps,
              [flagId]: Model.PropValue.cases.bool.make({ val: true }),
            }),
          ).toEqual(["false", "unset"]);
          expect(
            yield* ids({
              ...defaultProps,
              [flagId]: Model.PropValue.cases.bool.make({ val: false }),
            }),
          ).toEqual([]);

          const pull = yield* Stream.toPull(
            records
              .listStreamRecords({
                filter: [
                  Model.makeFilterExpr.cmp({ val: ["_tag", "=", "note"] }),
                  Model.makeFilterExpr.cmp({ val: ["title", "exists", false] }),
                  ...propertyComparisons(defaultProps),
                ],
                sort: "date",
              })
              .stream.pipe(Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b))),
          );

          expect((yield* pull)[0]?.map(({ id }) => id).toSorted()).toEqual(["false", "unset"]);

          const changing = yield* makeDoc();
          const recordId = Model.RecordId.make("unset");
          yield* attrs.setProp({
            doc: changing.doc,
            recordId,
            propId: BuiltinAttrs.archivedId,
            value: Model.PropValue.cases.bool.make({ val: true }),
          });
          yield* save(recordId, changing.doc);
          expect((yield* pull)[0]?.map(({ id }) => id)).toEqual(["false"]);

          yield* attrs.clearProp({ doc: changing.doc, propId: BuiltinAttrs.archivedId });
          yield* save(recordId, changing.doc);
          expect((yield* pull)[0]?.map(({ id }) => id).toSorted()).toEqual(["false", "unset"]);

          const prop = yield* flag.attrs.pipe(YSchema.set("_tag", "prop"));
          const flagProp = yield* prop.pipe(YSchema.set("prop_type", "bool"));

          yield* flagProp.pipe(
            YSchema.set("prop_default", Model.PropValue.cases.bool.make({ val: false })),
          );
          yield* save(flagId, flag.doc);
          expect(
            yield* ids({
              ...defaultProps,
              [flagId]: Model.PropValue.cases.bool.make({ val: true }),
            }),
          ).toEqual([]);
          expect(
            yield* ids({
              ...defaultProps,
              [flagId]: Model.PropValue.cases.bool.make({ val: false }),
            }),
          ).toEqual(["false", "unset"]);

          for (const value of [
            Model.PropValue.cases.text.make({ val: "planned" }),
            Model.PropValue.cases.number.make({ val: 7 }),
            Model.PropValue.cases.enum.make({ val: Model.RecordId.make("choice") }),
            Model.PropValue.cases.link.make({ val: Model.RecordId.make("person") }),
          ]) {
            const propId = Model.RecordId.make(value._tag);
            const def = yield* makeDoc();
            yield* attrs.initializeProp({ doc: def.doc, defaultValue: value });
            yield* save(propId, def.doc);
            expect(yield* ids({ [propId]: value })).toEqual([
              "false",
              "true",
              "unset",
              "wrong-kind",
            ]);

            const record = yield* makeDoc();

            const snapshot = Option.getOrThrow(
              yield* records.findById(Model.RecordId.make("false")),
            );

            if (snapshot.materializedYUpdate === null) throw new Error("Missing snapshot");
            Y.applyUpdate(record.doc, snapshot.materializedYUpdate);
            yield* attrs.setProp({
              doc: record.doc,
              recordId: Model.RecordId.make("false"),
              propId,
              value: Model.PropValue.cases.bool.make({ val: false }),
            });
            yield* save(Model.RecordId.make("false"), record.doc);
            expect(yield* ids({ [propId]: value })).toEqual(["true", "unset", "wrong-kind"]);
            expect(
              yield* ids({ [propId]: Model.PropValue.cases.bool.make({ val: false }) }),
            ).toEqual([]);
          }
        }).pipe(Effect.provide(Attrs.Service.layer), Effect.provideContext(device));
      }),
    );
  });

  it("filters across independent paths with defaults only for completely unset props", async () => {
    await run(
      Effect.gen(function* () {
        const device = yield* makeDevice();
        yield* Effect.gen(function* () {
          const attrs = yield* Attrs.Service;
          const writer = yield* OpLogWriter.Service;
          const materializer = yield* Materializer.Service;
          const records = yield* RecordRepo.Service;
          const first = Model.RecordId.make("rule:first");
          const second = Model.RecordId.make("rule:second");

          const definitions = [
            Model.PropValue.cases.bool.make({ val: true }),
            Model.PropValue.cases.text.make({ val: "high" }),
            Model.PropValue.cases.number.make({ val: 7 }),
            Model.PropValue.cases.enum.make({ val: Model.RecordId.make("high") }),
            Model.PropValue.cases.link.make({ val: Model.RecordId.make("person") }),
          ];

          const createDoc = () => {
            return Effect.acquireRelease(
              Effect.sync(() => RecordDoc.make()),
              ({ doc }) => Effect.sync(() => doc.destroy()),
            );
          };

          const save = (id: Model.RecordId, doc: Y.Doc) => {
            return writer.edit({
              recordId: id,
              createdAt,
              payload: Y.encodeStateAsUpdate(doc),
            });
          };

          for (const value of definitions) {
            const definition = yield* createDoc();
            yield* attrs.initializeProp({ doc: definition.doc, defaultValue: value });
            yield* save(Model.RecordId.make(`prop:${value._tag}`), definition.doc);
          }

          for (const id of ["unset", "grouped", "repeated", "wrong-kind", "different"]) {
            const recordId = Model.RecordId.make(id);
            const { doc } = yield* createDoc();
            ProsemirrorEncode.initializeDocument({
              doc,
              content: [{ type: "paragraph", content: [{ type: "text", text: id }] }],
            });

            for (const value of definitions) {
              const propId = Model.RecordId.make(`prop:${value._tag}`);

              const wrong = Predicate.isTagged(value, "bool")
                ? Model.PropValue.cases.number.make({ val: 1 })
                : Model.PropValue.cases.bool.make({ val: true });

              const different = Match.value(value).pipe(
                Match.tag("bool", () => Model.PropValue.cases.bool.make({ val: false })),
                Match.tag("text", () => Model.PropValue.cases.text.make({ val: "low" })),
                Match.tag("number", () => Model.PropValue.cases.number.make({ val: 8 })),
                Match.tag("enum", () => {
                  return Model.PropValue.cases.enum.make({ val: Model.RecordId.make("low") });
                }),
                Match.tag("link", () => {
                  return Model.PropValue.cases.link.make({
                    val: Model.RecordId.make("other"),
                  });
                }),
                Match.exhaustive,
              );

              if (id === "unset") continue;

              yield* attrs.setGroupProp({
                doc,
                recordId,
                propId,
                ruleId: Predicate.isTagged(value, "link") ? second : first,
                value: Match.value(id).pipe(
                  Match.when("wrong-kind", () => wrong),
                  Match.when("different", () => different),
                  Match.orElse(() => value),
                ),
              });

              if (id === "repeated") {
                yield* attrs.setProp({ doc, recordId, propId, value: wrong });
                yield* attrs.setGroupProp({ doc, recordId, ruleId: second, propId, value });
              }
            }

            yield* save(recordId, doc);
          }

          yield* materializer.catchUp();

          const props = Record.fromEntries(
            definitions.map((value) => [`prop:${value._tag}`, value]),
          );

          for (const filters of [
            ...definitions.map((value) => ({ [`prop:${value._tag}`]: value })),
            props,
          ]) {
            const filter = [
              Model.makeFilterExpr.cmp({ val: ["_tag", "=", "note"] }),
              Model.makeFilterExpr.cmp({ val: ["title", "exists", false] }),
              ...propertyComparisons(filters),
            ];

            const rows = yield* records.listStreamRecords({ filter, sort: "updated" }).exec;

            expect(rows.map(({ id }) => id).toSorted()).toEqual(["grouped", "repeated", "unset"]);
            expect(
              (yield* records.searchPreview(filter).exec).map(({ id }) => id).toSorted(),
            ).toEqual(["grouped", "repeated", "unset"]);

            const found = yield* records.findPreview([
              Model.makeFilterExpr.cmp({ val: ["id", "=", Model.RecordId.make("grouped")] }),
              ...filter,
            ]).exec;

            expect(found.pipe(Option.map(({ id }) => id))).toEqual(Option.some("grouped"));
          }
        }).pipe(Effect.provide(Attrs.Service.layer), Effect.provideContext(device));
      }),
    );
  });

  it("sets and clears boolean assignments through ordinary edits and SQL projections", async () => {
    await run(
      Effect.gen(function* () {
        const device = yield* makeDevice();
        yield* Effect.gen(function* () {
          const attrs = yield* Attrs.Service;
          const writer = yield* OpLogWriter.Service;
          const materializer = yield* Materializer.Service;
          const defsRepo = yield* PropDef.Service;
          const db = yield* DB.Service;
          const recordId = Model.RecordId.make("editable-record");

          const { doc } = yield* Effect.acquireRelease(
            Effect.sync(() => RecordDoc.make()),
            ({ doc }) => Effect.sync(() => doc.destroy()),
          );

          const save = () => {
            return writer
              .edit({
                recordId: recordId,
                createdAt,
                payload: Y.encodeStateAsUpdate(doc),
              })
              .pipe(Effect.andThen(materializer.catchUp()));
          };

          yield* attrs.setProp({
            doc,
            recordId,
            propId: BuiltinAttrs.archivedId,
            value: Model.PropValue.cases.bool.make({ val: false }),
          });
          yield* save();

          const defs = yield* defsRepo.listDefs().exec;

          expect(defs).toEqual([
            {
              id: BuiltinAttrs.archivedId,
              title: "Archived",

              prop_type: "bool",
              prop_default: Model.PropValue.cases.bool.make({ val: false }),
            },
            BuiltinAttrs.date,
            { id: "builtin:ext", title: "Extension", prop_type: "text", prop_default: null },
          ]);

          const values = db.query(
            Query.select(Tables.props.columns).pipe(Query.from(Tables.props)),
          );

          expect(yield* values).toEqual([
            {
              recordId,
              path: [],
              propId: BuiltinAttrs.archivedId,
              value: Model.PropValue.cases.bool.make({ val: false }),
            },
          ]);

          yield* attrs.setProp({
            doc,
            recordId,
            propId: BuiltinAttrs.archivedId,
            value: Model.PropValue.cases.bool.make({ val: true }),
          });
          yield* save();
          expect(yield* values).toEqual([
            {
              recordId,
              path: [],
              propId: BuiltinAttrs.archivedId,
              value: Model.PropValue.cases.bool.make({ val: true }),
            },
          ]);

          yield* attrs.clearProp({ doc, propId: BuiltinAttrs.archivedId });
          yield* save();
          expect(yield* values).toEqual([]);
          expect(doc.getMap("attrs").toJSON()).toEqual({ props: {} });
        }).pipe(
          Effect.provide(Attrs.Service.layer),
          Effect.provide(PropRecordRepo.Service.layer),
          Effect.provideContext(device),
        );
      }),
    );
  });

  it("queries every def kind with matching defaults and link targets", async () => {
    await run(
      Effect.gen(function* () {
        const device = yield* makeDevice();
        yield* Effect.gen(function* () {
          const writer = yield* OpLogWriter.Service;
          const materializer = yield* Materializer.Service;
          const repo = yield* PropRecordRepo.Service;
          const records = yield* RecordRepo.Service;

          const values = [
            Model.PropValue.cases.text.make({ val: "hello" }),
            Model.PropValue.cases.number.make({ val: 7 }),
            Model.PropValue.cases.bool.make({ val: false }),
            Model.PropValue.cases.enum.make({ val: Model.RecordId.make("option") }),
            Model.PropValue.cases.link.make({ val: Model.RecordId.make("target") }),
          ];

          const targets: Model.TargetFilter = [
            Model.makeTargetFilterExpr.cmp({ val: ["_tag", "=", "note"] }),
            Model.makeTargetFilterExpr.cmp({ val: ["title", "exists", true] }),
            Filters.aliases.unarchived.make(),
          ];

          for (const value of values) {
            const { doc, attrs } = yield* Effect.acquireRelease(
              Effect.sync(() => RecordDoc.make()),
              ({ doc }) => Effect.sync(() => doc.destroy()),
            );

            const prop = yield* attrs.pipe(YSchema.set("_tag", "prop"));
            yield* prop.pipe(YSchema.set("prop_type", value._tag));
            yield* prop.pipe(YSchema.set("prop_default", value));

            if (Model.PropValue.guards.link(value)) {
              const link = yield* prop.pipe(YSchema.set("prop_type", "link"));
              yield* link.pipe(YSchema.set("prop_targets", targets));
            }

            yield* writer.edit({
              recordId: Model.RecordId.make(value._tag),
              createdAt,
              payload: Y.encodeStateAsUpdate(doc),
            });
          }

          yield* materializer.catchUp();

          const defs = yield* repo.listDefs().exec;

          expect(defs).toHaveLength(values.length);

          for (const value of values) {
            expect(defs.find((def) => def.prop_type === value._tag)).toMatchObject({
              prop_default: value,
            });

            const filter = Schema.decodeUnknownSync(Model.TargetFilter)([
              Model.makeTargetFilterExpr.cmp({ val: ["_tag", "=", "prop"] }),
              Model.makeTargetFilterExpr.cmp({
                val: ["prop_type", "=", value._tag],
              }),
            ]);

            const rows = yield* records.listStreamRecords({ filter, sort: "updated" }).exec;

            expect(rows.map(({ id }) => id)).toEqual([value._tag]);
          }

          expect(defs.find((def) => def.prop_type === "link")).toMatchObject({
            prop_targets: targets,
          });
        }).pipe(Effect.provide(PropRecordRepo.Service.layer), Effect.provideContext(device));
      }),
    );
  });

  it("provides builtin properties without creating a record or operation", async () => {
    await run(
      Effect.gen(function* () {
        const device = yield* makeDevice();
        yield* Effect.gen(function* () {
          const definitions = yield* PropDef.Service;
          const log = yield* OpLog.Service;
          const records = yield* RecordRepo.Service;
          expect(yield* log.allVisibleRecordOps()).toEqual([]);
          expect(yield* records.findById(BuiltinAttrs.archivedId)).toEqual(Option.none());
          expect(yield* records.findById(BuiltinAttrs.dateId)).toEqual(Option.none());
          const defs = definitions.listDefs();
          expect(yield* defs.exec).toEqual(BuiltinAttrs.defs);
          expect(yield* Stream.runHead(defs.stream)).toEqual(Option.some(BuiltinAttrs.defs));
        }).pipe(Effect.provideContext(device));
      }),
    );
  });

  it("computes effective date from top-level builtin:date and falls back to createdAt when unset", async () => {
    await run(
      Effect.gen(function* () {
        const device = yield* makeDevice();
        yield* Effect.gen(function* () {
          const attrs = yield* Attrs.Service;
          const writer = yield* OpLogWriter.Service;
          const materializer = yield* Materializer.Service;
          const records = yield* RecordRepo.Service;
          const recordId = Model.RecordId.make("dated-note");

          const { doc } = yield* Effect.acquireRelease(
            Effect.sync(() => RecordDoc.make()),
            ({ doc }) => Effect.sync(() => doc.destroy()),
          );

          const save = () => {
            return writer
              .edit({
                recordId,
                createdAt,
                payload: Y.encodeStateAsUpdate(doc),
              })
              .pipe(Effect.andThen(materializer.catchUp()));
          };

          const streamDate = () => {
            return records
              .listStreamRecords({ filter: [], sort: "date" })
              .exec.pipe(Effect.map((rows) => rows.find((row) => row.id === recordId)?.date));
          };

          ProsemirrorEncode.initializeDocument({ doc, content: [{ type: "paragraph" }] });
          yield* save();
          const initialDate = (yield* records.getById(recordId)).date;
          expect(yield* streamDate()).toBe(initialDate);

          // A grouped builtin:date does not override the record's top-level effective date.
          yield* attrs.setGroupProp({
            doc,
            recordId,
            ruleId: Model.RecordId.make("rule-1"),
            propId: BuiltinAttrs.dateId,
            value: Model.PropValue.cases.date.make({ val: "2020-01-01" }),
          });
          yield* save();
          expect((yield* records.getById(recordId)).date).toBe(initialDate);
          expect(yield* streamDate()).toBe(initialDate);

          yield* attrs.setProp({
            doc,
            recordId,
            propId: BuiltinAttrs.dateId,
            value: Model.PropValue.cases.date.make({ val: "2024-02-29" }),
          });
          yield* save();
          expect((yield* records.getById(recordId)).date).toBe("2024-02-29");
          expect(yield* streamDate()).toBe("2024-02-29");

          yield* attrs.clearProp({ doc, propId: BuiltinAttrs.dateId });
          yield* save();
          expect((yield* records.getById(recordId)).date).toBe(initialDate);
          expect(yield* streamDate()).toBe(initialDate);
        }).pipe(Effect.provide(Attrs.Service.layer), Effect.provideContext(device));
      }),
    );
  });

  it("rejects builtin-prefixed IDs before inserting edits", async () => {
    const formatIssue = SchemaIssue.makeFormatterDefault();

    await run(
      Effect.gen(function* () {
        const device = yield* makeDevice();
        yield* Effect.gen(function* () {
          const log = yield* OpLog.Service;
          const writer = yield* OpLogWriter.Service;
          const records = yield* RecordRepo.Service;
          const materializer = yield* Materializer.Service;
          const db = yield* DB.Service;

          for (const recordId of [
            BuiltinAttrs.archivedId,
            BuiltinAttrs.dateId,
            Model.RecordId.make("builtin:anything"),
            Model.RecordId.make("builtin:"),
          ]) {
            const edit = {
              recordId,
              createdAt,
              payload: new Uint8Array([0, 0]),
            };

            const createError = yield* writer.edit(edit).pipe(Effect.flip);
            assert(SchemaIssue.isIssue(createError));
            expect(formatIssue(createError)).toContain("Record IDs cannot start with builtin:");
          }

          expect(yield* log.allVisibleRecordOps()).toEqual([]);
          expect(yield* records.findAllNotes().exec).toEqual([]);

          yield* writer.edit({
            recordId: Model.RecordId.make("ordinary"),
            createdAt,
            payload: new Uint8Array([0, 0]),
          });
          yield* materializer.catchUp();
          yield* materializer.catchUp();
          expect(
            (yield* db.query(
              Query.select({ id: Tables.records.id }).pipe(Query.from(Tables.records)),
            )).map((row) => row.id),
          ).toEqual(["ordinary"]);
          expect(yield* log.allVisibleRecordOps()).toHaveLength(1);
          expect(
            yield* db.query(
              Query.select({
                lastAppliedLocalSeq: Tables.materializationCheckpoint.lastAppliedLocalSeq,
              }).pipe(Query.from(Tables.materializationCheckpoint)),
            ),
          ).toEqual([{ lastAppliedLocalSeq: yield* log.getMaxLocalSeq().exec }]);
          expect(yield* records.findById(BuiltinAttrs.archivedId)).toEqual(Option.none());
          expect(yield* records.findById(Model.RecordId.make("ordinary"))).not.toEqual(
            Option.none(),
          );
        }).pipe(Effect.provideContext(device));
      }),
    );
  });
});

function makeDevice() {
  const services = Layer.mergeAll(PropDef.Service.layer, GraphSyncOpLog.Service.layer).pipe(
    Layer.provideMerge(GraphSyncEncryption.Service.layer),
    Layer.provideMerge(NodeTestRuntime.runtimeLayer),
    Layer.provide(
      Layer.succeed(GraphSyncContext.Context, {
        graphId: "graph",
        graphKey: new Uint8Array(32).fill(7),
        publishFile: () => Effect.die("Unexpected file upload"),
      }),
    ),
    Layer.provide(
      Layer.succeed(DB.Config, {
        localGraphId: "graph",
        databasePath: ":memory:",
        oplogDatabasePath: ":memory:",
      }),
    ),
    Layer.provide(NodeServices.layer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(Reactivity.layer),
    Layer.fresh,
  );

  return Layer.build(services);
}

function run(program: Effect.Effect<void, unknown, Scope.Scope>) {
  return Effect.runPromise(Effect.scoped(program));
}

function propertyComparisons(
  values: Readonly<Record<string, Model.PropValue>>,
): Model.TargetFilter {
  return Record.toEntries(values).map(([id, value]) => {
    return Model.makeTargetFilterExpr.cmp({
      val: [["prop", Model.RecordId.make(id)], "=", value],
    });
  });
}
