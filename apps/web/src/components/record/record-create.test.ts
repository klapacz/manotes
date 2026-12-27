import { StreamSettings } from "@manotes/shared/record/stream-settings";
import { Filters } from "@manotes/shared/record/filters";
import type { RecordRepo } from "@manotes/shared/record.repo";
import { Data, Effect, Layer, Predicate } from "effect";
import { SecureRandom } from "effect/crypto";
import { describe, expect, it, vi } from "vite-plus/test";
import * as Y from "yjs";
import { MaterializedEventService } from "../../lib/materialized-event.service";
import { RecordSchema } from "@manotes/shared/record.schema";
import { PaneSchema } from "@manotes/shared/record/pane.schema";
import { Attrs } from "@manotes/shared/attrs.service";
import { AttrsSchema } from "@manotes/shared/attrs.schema";
import { BuiltinAttrs } from "@manotes/shared/builtin-attrs";
import { RecordDoc } from "@manotes/shared/record/doc";
import { YSchema } from "@manotes/shared/y-schema";
import { ProsemirrorMaterializer } from "@manotes/shared/prosemirror-materializer.utils";
import { RECORD_SCHEMA } from "@manotes/shared/prosemirror/app-schema";
import { MdSerialize } from "@manotes/shared/prosemirror/md/serialize";
import { prefilledPayload, useCreateRecord, type CreateInput } from "./record-create";

vi.mock("../../lib", () => ({
  MaterializedEventService,
  BranchRt: {
    bind: <T>(creator: (rt: { fn: <A>(value: A) => A }) => T) => {
      return () => {
        return creator({ fn: (value) => value });
      };
    },
  },
}));

vi.mock("../../lib/atom-solid", () => ({
  useAtom: (
    bound: () => (
      input: CreateInput,
    ) => Effect.Effect<
      RecordRepo.Record,
      unknown,
      MaterializedEventService.Service | Attrs.Service
    >,
  ) => {
    return [
      undefined,
      (input: CreateInput) => {
        return Effect.runPromise(
          bound()(input).pipe(
            Effect.provide(Attrs.Service.layer),
            Effect.provideService(
              MaterializedEventService.Service,
              MaterializedEventService.Service.of({
                create: (input) => {
                  return Effect.sync(() => {
                    expectBlankPayload(input.payload);

                    return {
                      id: RecordSchema.Id.make(input.recordId),
                      title: null,
                      content: { type: "doc", content: [{ type: "paragraph" }] },
                      text: "",
                      date: "2026-10-08",
                      materializedYUpdate: input.payload,
                      createdAt: input.createdAt,
                      updatedAt: input.createdAt,
                      lastEventLocalSeq: 1,
                    };
                  });
                },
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
  const defaultTargetFilter: AttrsSchema.TargetFilter = [
    AttrsSchema.makeTargetFilterExpr.cmp({ val: ["_tag", "=", "note"] }),
    Filters.aliases.unarchived.make(),
  ];

  it("creates a rule with default unarchived note targets and an empty expectations map", () => {
    const payload = Effect.runSync(
      prefilledPayload(
        PaneSchema.Pane.cases.stream.make({
          paneId: PaneSchema.Id.make("rules"),
          filter: [AttrsSchema.makeFilterExpr.cmp({ val: ["_tag", "=", "rule"] })],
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
          rule_storage: AttrsSchema.RuleStorage.cases.top.make({}),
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
        PaneSchema.Pane.cases.stream.make({
          paneId: PaneSchema.Id.make("presets"),
          filter: [AttrsSchema.makeFilterExpr.cmp({ val: ["_tag", "=", "preset"] })],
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
        PaneSchema.Pane.cases.stream.make({
          paneId: PaneSchema.Id.make("clients"),
          filter: [AttrsSchema.makeFilterExpr.cmp({ val: ["_tag", "=", "client"] })],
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
    const enum_parent = RecordSchema.Id.make("priority");

    const payload = Effect.runSync(
      prefilledPayload(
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
        PaneSchema.Pane.cases.stream.make({
          paneId: PaneSchema.Id.make("prop"),
          filter: [AttrsSchema.makeFilterExpr.cmp({ val: ["_tag", "=", "prop"] })],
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
        [BuiltinAttrs.dateId]: AttrsSchema.PropVal.cases.date.make({ val: "2026-10-01" }),
      });
    } finally {
      docWithDate.destroy();
    }
  });

  it("seeds an ordinary stream with an empty paragraph", () => {
    expectBlankPayload(
      Effect.runSync(
        prefilledPayload(
          PaneSchema.Pane.cases.stream.make({
            paneId: PaneSchema.Id.make("stream"),
            filter: [
              AttrsSchema.makeFilterExpr.cmp({ val: ["_tag", "=", "note"] }),
              AttrsSchema.makeFilterExpr.cmp({ val: ["title", "exists", false] }),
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
        PaneSchema.Pane.cases.stream.make({
          paneId: PaneSchema.Id.make("pages"),
          filter: [
            AttrsSchema.makeFilterExpr.cmp({ val: ["_tag", "=", "note"] }),
            AttrsSchema.makeFilterExpr.cmp({ val: ["title", "exists", true] }),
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

  it("prefills all required outgoing links and skips incoming and optional links", () => {
    const first = RecordSchema.Id.make("first");
    const second = RecordSchema.Id.make("second");
    const ignored = RecordSchema.Id.make("ignored");
    const expr = AttrsSchema.makeFilterExpr;

    const payload = Effect.runSync(
      prefilledPayload(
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
