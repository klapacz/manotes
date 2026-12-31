import { jsonFromNode } from "prosekit/core";
import * as Model from "@manotes/model";
import { StreamSettings } from "@manotes/shared/record/stream-settings";
import { Filters } from "@manotes/shared/record/filters";
import type { RecordRepo } from "@manotes/shared/record.repo";
import { Data, Effect, Layer, Predicate } from "effect";
import { SecureRandom } from "effect/crypto";
import { describe, expect, it, vi } from "vite-plus/test";
import * as Y from "yjs";
import { RecordFiles } from "../../lib/record-files";
import { MaterializedOpService } from "../../lib/materialized-op.service";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import { Attrs } from "@manotes/shared/attrs.service";
import { AttrsSchema } from "@manotes/shared/attrs.schema";
import { BuiltinAttrs } from "@manotes/shared/builtin-attrs";
import type { OpLogWriter } from "@manotes/shared/op-log-writer.service";
import { RecordDoc } from "@manotes/shared/record/doc";
import { YSchema } from "@manotes/shared/y-schema";
import { ProsemirrorMaterializer } from "@manotes/shared/prosemirror-materializer.utils";
import { RECORD_SCHEMA } from "@manotes/shared/prosemirror/app-schema";
import { MdSerialize } from "@manotes/shared/prosemirror/md/serialize";
import { prefilledPayload, useCreateRecord, type CreateInput } from "./record-create";

vi.mock("../../lib", () => ({
  MaterializedOpService,
  BranchRt: {
    bind: <T>(creator: (rt: { fn: <A>(value: A) => A }) => T) => {
      return () => {
        return creator({ fn: (value) => value });
      };
    },
  },
}));

function materialize(input: OpLogWriter.Input) {
  return Effect.succeed({
    id: Model.RecordId.make(input.recordId),
    title: null,
    content: { type: "doc", content: [{ type: "paragraph" }] },
    text: "",
    date: "2026-10-08",
    materializedYUpdate: input.payload,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    lastAppliedLocalSeq: 1,
  });
}

const upload = vi.fn(materialize);

vi.mock("../../lib/atom-solid", () => ({
  useAtom: (
    bound: () => (
      input: CreateInput,
    ) => Effect.Effect<RecordRepo.Record, unknown, MaterializedOpService.Service | Attrs.Service>,
  ) => {
    return [
      undefined,
      (input: CreateInput) => {
        return Effect.runPromise(
          bound()(input).pipe(
            Effect.provide(Attrs.Service.layer),
            Effect.provideService(
              MaterializedOpService.Service,
              MaterializedOpService.Service.of({
                edit: (input) => {
                  expectBlankPayload(input.payload);

                  return materialize(input);
                },
                upload,
              }),
            ),
          ),
        );
      },
    ];
  },
}));

vi.mock("../ui/sonner", () => ({ toast: { promise: <T>(promise: Promise<T>) => promise } }));

const testLayer = Layer.mergeAll(Attrs.Service.layer, SecureRandom.layerWebCrypto);

describe("blank record creation", () => {
  const defaultTargetFilter: Model.TargetFilter = [
    Model.makeTargetFilterExpr.cmp({ val: ["_tag", "=", "note"] }),
    Filters.aliases.unarchived.make(),
  ];

  it("creates a rule with default unarchived note targets and an empty expectations map", () => {
    const payload = Effect.runSync(
      prefilledPayload(
        Model.RecordId.make("new-record"),
        PaneSchema.Pane.cases.stream.make({
          paneId: PaneSchema.Id.make("rules"),
          filter: [Model.makeFilterExpr.cmp({ val: ["_tag", "=", "rule"] })],
          sort: "updated",
          view: "full",
        }),
      ).pipe(Effect.provide(testLayer)),
    );

    const { doc, attrs } = RecordDoc.make();

    try {
      Y.applyUpdate(doc, payload);
      expect(Effect.runSync(YSchema.exportStrict(attrs))).toEqual(
        Data.taggedEnum<AttrsSchema.Attrs>().rule({
          props: {},
          rule_storage: Model.RuleStorage.cases.top.make({}),
          rule_expects: {},
          rule_targets: defaultTargetFilter,
        }),
      );
      expect(ProsemirrorMaterializer.yDocToNodeJSON({ yDoc: doc })).toMatchObject({
        content: [{ type: "heading", attrs: { level: 1 }, content: [{ text: "Untitled" }] }],
      });
    } finally {
      doc.destroy();
    }
  });

  it("creates a preset with default unarchived note filter and an editable heading", () => {
    const payload = Effect.runSync(
      prefilledPayload(
        Model.RecordId.make("new-record"),
        PaneSchema.Pane.cases.stream.make({
          paneId: PaneSchema.Id.make("presets"),
          filter: [Model.makeFilterExpr.cmp({ val: ["_tag", "=", "preset"] })],
          sort: "updated",
          view: "full",
        }),
      ).pipe(Effect.provide(testLayer)),
    );

    const { doc, attrs } = RecordDoc.make();

    try {
      Y.applyUpdate(doc, payload);
      expect(Effect.runSync(YSchema.exportStrict(attrs))).toEqual(
        Data.taggedEnum<AttrsSchema.Attrs>().preset({
          props: {},
          preset_filter: defaultTargetFilter,
        }),
      );
      expect(ProsemirrorMaterializer.yDocToNodeJSON({ yDoc: doc })).toMatchObject({
        content: [{ type: "heading", attrs: { level: 1 }, content: [{ text: "Untitled" }] }],
      });
    } finally {
      doc.destroy();
    }
  });

  it("creates a client with a generated 32-byte key and an editable heading", async () => {
    const payload = await Effect.runPromise(
      prefilledPayload(
        Model.RecordId.make("new-record"),
        PaneSchema.Pane.cases.stream.make({
          paneId: PaneSchema.Id.make("clients"),
          filter: [Model.makeFilterExpr.cmp({ val: ["_tag", "=", "client"] })],
          sort: "updated",
          view: "full",
        }),
      ).pipe(Effect.provide(testLayer)),
    );

    const { doc, attrs } = RecordDoc.make();

    try {
      Y.applyUpdate(doc, payload);
      const snapshot = Effect.runSync(YSchema.exportStrict(attrs));
      expect(Predicate.isTagged(snapshot, "client")).toBe(true);
      expect(Predicate.isTagged(snapshot, "client") ? snapshot.client_key.length : 0).toBe(32);
      expect(ProsemirrorMaterializer.yDocToNodeJSON({ yDoc: doc })).toMatchObject({
        content: [{ type: "heading", attrs: { level: 1 }, content: [{ text: "Untitled" }] }],
      });
    } finally {
      doc.destroy();
    }
  });

  it("creates an owned enum option with its parent and editable title in one update", () => {
    const enum_parent = Model.RecordId.make("priority");

    const payload = Effect.runSync(
      prefilledPayload(
        Model.RecordId.make("new-record"),
        PaneSchema.Pane.cases.stream.make({
          paneId: PaneSchema.Id.make("options"),
          filter: [Filters.enumOptions.make(enum_parent)],
          sort: "updated",
          view: "full",
        }),
      ).pipe(Effect.provide(testLayer)),
    );

    const { doc, attrs } = RecordDoc.make();

    try {
      Y.applyUpdate(doc, payload);
      const snapshot = Effect.runSync(YSchema.exportStrict(attrs));
      expect(snapshot._tag).toBe("owned");
      expect(snapshot).toMatchObject({
        owned_type: "enum_option",
        owned_parent: enum_parent,
        props: {},
      });
      expect(ProsemirrorMaterializer.yDocToNodeJSON({ yDoc: doc })).toMatchObject({
        content: [{ type: "heading", attrs: { level: 1 }, content: [{ text: "Untitled" }] }],
      });
    } finally {
      doc.destroy();
    }
  });

  it("seeds a bool property with an editable title and no default in the same Yjs update", () => {
    const payload = Effect.runSync(
      prefilledPayload(
        Model.RecordId.make("new-record"),
        PaneSchema.Pane.cases.stream.make({
          paneId: PaneSchema.Id.make("prop"),
          filter: [Model.makeFilterExpr.cmp({ val: ["_tag", "=", "prop"] })],
          sort: "updated",
          view: "full",
        }),
      ).pipe(Effect.provide(testLayer)),
    );

    const { doc, attrs } = RecordDoc.make();

    try {
      Y.applyUpdate(doc, payload);
      expect(Effect.runSync(YSchema.exportStrict(attrs))).toEqual(
        AttrsSchema.PropAttrs.cases.bool.make({
          prop_type: "bool",
        }),
      );
      expect(ProsemirrorMaterializer.yDocToNodeJSON({ yDoc: doc })).toEqual({
        type: "doc",
        content: [
          { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Untitled" }] },
        ],
      });
    } finally {
      doc.destroy();
    }
  });

  it.each([
    ["Wszywka - Vocal v3.wav", "Wszywka - Vocal v3", "wav"],
    ["take.v2.MP3", "take.v2", "MP3"],
    [".env.local", ".env", "local"],
    [".env", ".env", undefined],
    ["README", "README", undefined],
    ["take.", "take.", undefined],
  ] as const)(
    "stores %s by ID with an editable H1 and optional extension",
    async (name, title, extension) => {
      const file = new File(["fixture"], name);
      const save = vi.spyOn(RecordFiles, "save").mockReturnValue(Effect.succeed(undefined));
      const onCreated = vi.fn<(record: RecordRepo.Record) => void>();
      const { doc, attrs } = RecordDoc.make();
      upload.mockClear();

      try {
        useCreateRecord()({ upload: file }, onCreated);
        await vi.waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
        const record = onCreated.mock.calls[0]![0];
        expect(save).toHaveBeenCalledWith({ recordId: record.id, file });
        expect(upload).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ recordId: record.id }),
        );
        Y.applyUpdate(doc, record.materializedYUpdate!);
        const data = Effect.runSync(YSchema.exportStrict(attrs));
        expect(data._tag).toBe("file");

        if (extension === undefined) {
          expect(data.props).toEqual({});
        } else {
          expect(data.props).toEqual({
            [BuiltinAttrs.extId]: Model.PropValue.cases.text.make({ val: extension }),
          });
        }

        const body = ProsemirrorMaterializer.yDocToProseMirrorNode({ yDoc: doc });
        expect(ProsemirrorMaterializer.findFirstH1Text(jsonFromNode(body))).toBe(title);
        expect(MdSerialize.serialize(body).trim()).toBe(`# ${title}`);
      } finally {
        save.mockRestore();
        doc.destroy();
      }
    },
  );

  it("persists an empty paragraph before editor preload and only writes builtin:date when provided", async () => {
    const onCreated = vi.fn<(record: RecordRepo.Record) => void>();
    useCreateRecord()({}, onCreated);
    await vi.waitFor(() => expect(onCreated).toHaveBeenCalledOnce());

    const createdWithoutDate = onCreated.mock.calls[0]![0];
    const { doc: docWithoutDate, attrs: attrsWithoutDate } = RecordDoc.make();

    try {
      Y.applyUpdate(docWithoutDate, createdWithoutDate.materializedYUpdate!);
      expect(Effect.runSync(YSchema.exportStrict(attrsWithoutDate)).props).toEqual({});
    } finally {
      docWithoutDate.destroy();
    }

    const onCreatedWithDate = vi.fn<(record: RecordRepo.Record) => void>();
    useCreateRecord()({ date: "2026-10-01" }, onCreatedWithDate);
    await vi.waitFor(() => expect(onCreatedWithDate).toHaveBeenCalledOnce());

    const createdWithDate = onCreatedWithDate.mock.calls[0]![0];
    const { doc: docWithDate, attrs: attrsWithDate } = RecordDoc.make();

    try {
      Y.applyUpdate(docWithDate, createdWithDate.materializedYUpdate!);
      expect(Effect.runSync(YSchema.exportStrict(attrsWithDate)).props).toEqual({
        [BuiltinAttrs.dateId]: Model.PropValue.cases.date.make({ val: "2026-10-01" }),
      });
    } finally {
      docWithDate.destroy();
    }
  });

  it("seeds an ordinary stream with an empty paragraph", () => {
    expectBlankPayload(
      Effect.runSync(
        prefilledPayload(
          Model.RecordId.make("new-record"),
          PaneSchema.Pane.cases.stream.make({
            paneId: PaneSchema.Id.make("stream"),
            filter: [
              Model.makeFilterExpr.cmp({ val: ["_tag", "=", "note"] }),
              Model.makeFilterExpr.cmp({ val: ["title", "exists", false] }),
              Filters.aliases.unarchived.make(),
            ],
            sort: "date",
            view: "full",
          }),
        ).pipe(Effect.provide(testLayer)),
      ),
    );
  });

  it("seeds a titled stream with an editable heading", () => {
    const payload = Effect.runSync(
      prefilledPayload(
        Model.RecordId.make("new-record"),
        PaneSchema.Pane.cases.stream.make({
          paneId: PaneSchema.Id.make("pages"),
          filter: [
            Model.makeFilterExpr.cmp({ val: ["_tag", "=", "note"] }),
            Model.makeFilterExpr.cmp({ val: ["title", "exists", true] }),
            Filters.aliases.unarchived.make(),
          ],
          sort: "updated",
          view: "full",
        }),
      ).pipe(Effect.provide(testLayer)),
    );

    const doc = new Y.Doc();

    try {
      Y.applyUpdate(doc, payload);
      expect(ProsemirrorMaterializer.yDocToNodeJSON({ yDoc: doc })).toEqual({
        type: "doc",
        content: [
          { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Untitled" }] },
        ],
      });
    } finally {
      doc.destroy();
    }
  });

  it("prefills required property equalities without choosing between alternatives", () => {
    const expr = Model.makeFilterExpr;
    const task = Model.PropValue.cases.enum.make({ val: Model.RecordId.make("option:kind:task") });

    const project = Model.PropValue.cases.link.make({
      val: Model.RecordId.make("project:manotes"),
    });

    const eq = (id: string, value: Model.PropValue) => {
      return expr.cmp({ val: [["prop", Model.RecordId.make(id)], "=", value] });
    };

    const pane = PaneSchema.Pane.cases.stream.make({
      paneId: PaneSchema.Id.make("tasks"),
      ...StreamSettings.defaultDisplay,
      filter: [
        ...StreamSettings.defaultFilter,
        eq("prop:kind", task),
        expr.and({ val: [eq("prop:project", project)] }),
        expr.or({ val: [eq("optional", task)] }),
        expr.not({ val: eq("excluded", task) }),
        eq("conflict", task),
        eq("conflict", Model.PropValue.cases.enum.make({ val: Model.RecordId.make("other") })),
      ],
    });

    const payload = Effect.runSync(
      prefilledPayload(Model.RecordId.make("new-record"), pane).pipe(Effect.provide(testLayer)),
    );

    const { doc, attrs } = RecordDoc.make();

    try {
      Y.applyUpdate(doc, payload);
      expect(Effect.runSync(YSchema.exportStrict(attrs)).props).toEqual({
        "prop:kind": task,
        "prop:project": project,
      });
    } finally {
      doc.destroy();
    }
  });

  it("prefills all required outgoing links and skips incoming and optional links", () => {
    const first = Model.RecordId.make("first");
    const second = Model.RecordId.make("second");
    const ignored = Model.RecordId.make("ignored");
    const expr = Model.makeFilterExpr;

    const payload = Effect.runSync(
      prefilledPayload(
        Model.RecordId.make("new-record"),
        PaneSchema.Pane.cases.stream.make({
          paneId: PaneSchema.Id.make("links"),
          ...StreamSettings.defaultDisplay,
          filter: [
            expr.and({ val: [expr.cmp({ val: [["link", "->", first], "exists", true] })] }),
            expr.or({ val: [expr.cmp({ val: [["link", "->", ignored], "exists", true] })] }),
            expr.cmp({ val: [["link", "<-", ignored], "exists", true] }),
            expr.cmp({ val: [["link", "->", second], "exists", true] }),
          ],
        }),
      ).pipe(Effect.provide(testLayer)),
    );

    const doc = new Y.Doc();

    try {
      Y.applyUpdate(doc, payload);
      expect(ProsemirrorMaterializer.yDocToNodeJSON({ yDoc: doc })).toEqual({
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "backlink", attrs: { id: first } }] },
          { type: "paragraph", content: [{ type: "backlink", attrs: { id: second } }] },
        ],
      });
    } finally {
      doc.destroy();
    }
  });
});

function expectBlankPayload(payload: Uint8Array<ArrayBufferLike>): void {
  const yDoc = new Y.Doc();

  try {
    Y.applyUpdate(yDoc, payload);
    const content = ProsemirrorMaterializer.yDocToNodeJSON({ yDoc });
    expect(content).toEqual({ type: "doc", content: [{ type: "paragraph" }] });
    const doc = RECORD_SCHEMA.nodeFromJSON(content);
    doc.check();
    expect(MdSerialize.serialize(doc)).toBe("<!-- manotes:empty-paragraph -->\n");
  } finally {
    yDoc.destroy();
  }
}
