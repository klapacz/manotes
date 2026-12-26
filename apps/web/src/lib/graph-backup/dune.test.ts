import { DateTime, Effect, Schema } from "effect";
import { describe, expect, it } from "vite-plus/test";
import * as Y from "yjs";
import { AttrsSchema } from "@manotes/shared/attrs.schema";
import { BuiltinAttrs } from "@manotes/shared/builtin-attrs";
import { Msgpack } from "@manotes/shared/msgpack";
import { GraphBackupSchema } from "@manotes/shared/graph-backup/schema";
import { GraphBackupDune } from "./dune";
import { GraphBackupFile } from "./file";

const date = Schema.encodeSync(Msgpack.schema(Schema.Struct({ date: Schema.String })));

const recordId = AttrsSchema.RecordId.make("garden");

const createdAt = DateTime.makeUnsafe("2026-03-01T10:00:00Z");

const base = { recordId, createdAt };

const read = (events: typeof GraphBackupDune.Bundle.Type.events) => {
  const file = Schema.encodeSync(Schema.fromJsonString(GraphBackupDune.Bundle))({
    version: 2,
    exportedAt: createdAt,
    sourceGraphDisplayName: "Dune",
    events,
  });

  return Effect.runPromise(
    GraphBackupFile.readBackupFile(new File([file], "dune.manotes-events.json")),
  );
};

describe("Dune backup import", () => {
  it("preserves event order and dates set before the first custom property", async () => {
    const source = new Y.Doc();
    const restored = new Y.Doc();

    try {
      source.getText("body").insert(0, "Garden");
      const first = Y.encodeStateAsUpdate(source);
      const before = Y.encodeStateVector(source);
      const props = new Y.Map();
      source.getMap("attrs").set("props", props);
      props.set("status", AttrsSchema.PropVal.cases.text.make({ val: "Spring" }));

      const backup = await read([
        { ...base, id: "first", type: "update", payload: first },
        { ...base, id: "date", type: "date", payload: date({ date: "2026-03-04" }) },
        { ...base, id: "props", type: "update", payload: Y.encodeStateAsUpdate(source, before) },
        { ...base, id: "later", type: "date", payload: date({ date: "2026-04-04" }) },
      ]);

      const file = await Effect.runPromise(GraphBackupSchema.encodeFile(backup));
      const exported = await Effect.runPromise(GraphBackupSchema.decodeFile(file));
      const edits = exported.ops.filter(GraphBackupSchema.Op.guards.edit);
      expect(edits.map((event) => event.parentIds)).toEqual([[], ["first"], ["date"], ["props"]]);
      expect(edits.map((event) => event.id)).toEqual(["first", "date", "props", "later"]);

      for (const event of edits) {
        Y.applyUpdate(restored, event.payload);

        if (event.id === "props") {
          expect(restored.getMap("attrs").toJSON().props[BuiltinAttrs.dateId].val).toBe(
            "2026-03-04",
          );
        }
      }

      expect(restored.getText("body").toJSON()).toBe("Garden");
      expect(restored.getMap("attrs").toJSON().props).toEqual({
        status: AttrsSchema.PropVal.cases.text.make({ val: "Spring" }),
        [BuiltinAttrs.dateId]: AttrsSchema.PropVal.cases.date.make({ val: "2026-04-04" }),
      });
    } finally {
      source.destroy();
      restored.destroy();
    }
  });

  it("converts nested date predicates in stream references, presets and targets", async () => {
    const source = new Y.Doc();
    const restored = new Y.Doc();

    try {
      // eslint-disable-next-line anti-slop-effect/no-manual-tagged-construction -- Dune wire format predates date properties.
      const filter = [{ _tag: "or", val: [{ _tag: "cmp", val: ["date", "=", "2026-05-01"] }] }];
      const attrs = source.getMap("attrs");
      attrs.set("preset_filter", filter);
      attrs.set("rule_targets", filter);
      attrs.set("prop_targets", filter);
      const ref = new Y.XmlElement("streamRef");
      source.getXmlFragment("prosemirror").push([ref]);
      // SAFETY: y-prosemirror writes JSON attributes despite Yjs defaulting to strings.
      const reference = ref as Y.XmlElement<{ filter: typeof filter }>;
      reference.setAttribute("filter", filter);

      const first = Y.encodeStateAsUpdate(source);
      const beforeChange = Y.encodeStateVector(source);
      attrs.set("preset_filter", []);
      reference.setAttribute("filter", []);
      const changed = Y.encodeStateAsUpdate(source, beforeChange);
      attrs.delete("rule_targets");
      reference.removeAttribute("filter");

      const backup = await read([
        { ...base, id: "ref", type: "update", payload: first },
        { ...base, id: "change", type: "update", payload: changed },
        { ...base, id: "remove", type: "update", payload: Y.encodeStateAsUpdate(source) },
      ]);

      const edits = backup.ops.filter(GraphBackupSchema.Op.guards.edit);
      Y.applyUpdate(restored, edits[0]!.payload);

      const expected = [
        AttrsSchema.makeFilterExpr.or({
          val: [
            AttrsSchema.makeFilterExpr.cmp({
              val: [
                ["prop", BuiltinAttrs.dateId],
                "=",
                AttrsSchema.PropVal.cases.date.make({ val: "2026-05-01" }),
              ],
            }),
          ],
        }),
      ];

      expect(restored.getMap("attrs").toJSON()).toEqual({
        preset_filter: expected,
        rule_targets: expected,
        prop_targets: expected,
      });
      const node = restored.getXmlFragment("prosemirror").get(0);
      expect(node instanceof Y.XmlElement && node.getAttribute("filter")).toEqual(expected);

      Y.applyUpdate(restored, edits[1]!.payload);
      expect(restored.getMap("attrs").get("preset_filter")).toEqual([]);
      expect(node instanceof Y.XmlElement && node.getAttribute("filter")).toEqual([]);

      Y.applyUpdate(restored, edits[2]!.payload);
      expect(restored.getMap("attrs").has("rule_targets")).toBe(false);
      expect(node instanceof Y.XmlElement && node.getAttribute("filter")).toBeUndefined();
    } finally {
      source.destroy();
      restored.destroy();
    }
  });

  it("replays an older Sand stream reference before its Dune replacement", async () => {
    const source = new Y.Doc();
    const restored = new Y.Doc();

    try {
      const legacy = { type: "pages", backlinksTo: "garden", search: "basil" };
      const element = new Y.XmlElement("streamRef");
      source.getXmlFragment("prosemirror").push([element]);
      // SAFETY: y-prosemirror writes JSON attributes despite Yjs defaulting to strings.
      const ref = element as Y.XmlElement<{ filter: typeof legacy | AttrsSchema.Filter }>;
      ref.setAttribute("filter", legacy);
      const first = Y.encodeStateAsUpdate(source);
      const before = Y.encodeStateVector(source);
      ref.setAttribute("filter", []);

      const backup = await read([
        { ...base, id: "sand", type: "update", payload: first },
        { ...base, id: "dune", type: "update", payload: Y.encodeStateAsUpdate(source, before) },
      ]);

      const edits = backup.ops.filter(GraphBackupSchema.Op.guards.edit);
      Y.applyUpdate(restored, edits[0]!.payload);
      const node = restored.getXmlFragment("prosemirror").get(0);
      expect(node instanceof Y.XmlElement && node.getAttribute("filter")).toEqual(
        expect.arrayContaining([
          AttrsSchema.makeFilterExpr.cmp({ val: ["body", "contains", "basil"] }),
          AttrsSchema.makeFilterExpr.cmp({ val: [["link", "->", recordId], "exists", true] }),
        ]),
      );

      Y.applyUpdate(restored, edits[1]!.payload);
      expect(node instanceof Y.XmlElement && node.getAttribute("filter")).toEqual([]);
    } finally {
      source.destroy();
      restored.destroy();
    }
  });

  it("rejects malformed dates before provisioning the graph", async () => {
    await expect(
      read([{ ...base, id: "date", type: "date", payload: date({ date: "2026-02-30" }) }]),
    ).rejects.toThrow();
  });
});
