import { DateTime, Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";
import * as Y from "yjs";
import { prosemirrorToYXmlFragment } from "y-prosemirror";
import { AttrsSchema } from "../attrs.schema";
import { BuiltinAttrs } from "../builtin-attrs";
import { OpGraph } from "../op-graph";
import { OplogTables } from "../oplog.tables";
import { RECORD_SCHEMA } from "../prosemirror/app-schema";
import { getProsemirrorXmlFragment } from "../prosemirror/yjs";
import { RecordSchema } from "../record.schema";
import { YSchema } from "../y-schema";
import { RecordDiffEngine } from "./diff";
import { RecordDoc } from "./doc";
import { RecordRevisions } from "./revisions";

function makeEvent(opts: {
  localSeq: number;
  payload: Uint8Array;
  epochMs: number;
  recordId?: RecordSchema.Id;
}): OplogTables.EditOp {
  return OplogTables.Op.cases.edit.make({
    localSeq: opts.localSeq,
    id: OplogTables.OpId.make(`evt-${opts.localSeq}`),
    branchId: OpGraph.mainBranchId,
    recordId: opts.recordId ?? RecordSchema.Id.make("rec-1"),
    payload: opts.payload,
    createdAt: DateTime.makeUnsafe(opts.epochMs),
    commitSeq: null,
  });
}

function captureUpdate(doc: Y.Doc, mutate: () => void): Uint8Array {
  const prevState = Y.encodeStateVector(doc);
  mutate();

  return Y.encodeStateAsUpdate(doc, prevState);
}

describe("RecordRevisions", () => {
  it("groups consecutive events by time gap, including backdated synced events", () => {
    const t0 = 1_700_000_000_000;

    const events = [
      makeEvent({ localSeq: 1, payload: new Uint8Array(), epochMs: t0 }),
      makeEvent({ localSeq: 2, payload: new Uint8Array(), epochMs: t0 + 1_000 }),
      makeEvent({ localSeq: 3, payload: new Uint8Array(), epochMs: t0 + 20_000 }),
      makeEvent({ localSeq: 4, payload: new Uint8Array(), epochMs: t0 + 22_000 }),
      makeEvent({ localSeq: 5, payload: new Uint8Array(), epochMs: t0 - 60_000 }),
    ];

    const groups = RecordRevisions.groupEvents(events, { gapMs: 5_000 });
    expect(groups).toHaveLength(3);
    expect(groups[0]!.firstLocalSeq).toBe(1);
    expect(groups[0]!.lastLocalSeq).toBe(2);
    expect(groups[1]!.firstLocalSeq).toBe(3);
    expect(groups[1]!.lastLocalSeq).toBe(4);
    expect(groups[2]!.firstLocalSeq).toBe(5);
    expect(groups[2]!.lastLocalSeq).toBe(5);
  });

  it("reconstructs ProseMirror docs, dates, and attrs newest-first without mutating earlier snapshots", async () => {
    const t0 = 1_700_000_000_000;
    const propId = RecordSchema.Id.make("prop-1");
    const { doc: yDoc, attrs } = RecordDoc.make();

    const u1 = captureUpdate(yDoc, () => {
      const pmDoc = RECORD_SCHEMA.node("doc", null, [
        RECORD_SCHEMA.node("paragraph", null, RECORD_SCHEMA.text("First version")),
      ]);

      prosemirrorToYXmlFragment(pmDoc, getProsemirrorXmlFragment(yDoc));
    });

    const u2 = captureUpdate(yDoc, () => {
      const fragment = getProsemirrorXmlFragment(yDoc);
      fragment.delete(0, fragment.length);

      const pmDoc = RECORD_SCHEMA.node("doc", null, [
        RECORD_SCHEMA.node("paragraph", null, RECORD_SCHEMA.text("Second version")),
      ]);

      prosemirrorToYXmlFragment(pmDoc, fragment);
    });

    const u3 = captureUpdate(yDoc, () => {
      Effect.runSync(
        YSchema.upsertMap(attrs, "props").pipe(
          Effect.flatMap(
            YSchema.set({ id: propId }, AttrsSchema.PropVal.cases.text.make({ val: "ready" })),
          ),
        ),
      );
    });

    const u4 = captureUpdate(yDoc, () => {
      Effect.runSync(
        YSchema.upsertMap(attrs, "props").pipe(
          Effect.flatMap(
            YSchema.set(
              { id: BuiltinAttrs.dateId },
              AttrsSchema.PropVal.cases.date.make({ val: "2026-11-28" }),
            ),
          ),
        ),
      );
    });

    const events: OplogTables.EditOp[] = [
      makeEvent({ localSeq: 1, payload: u1, epochMs: t0 }),
      makeEvent({ localSeq: 2, payload: u2, epochMs: t0 + 10_000 }),
      makeEvent({ localSeq: 3, payload: u3, epochMs: t0 + 20_000 }),
      makeEvent({ localSeq: 4, payload: u4, epochMs: t0 + 21_000 }),
    ];

    const revisions = await Effect.runPromise(
      RecordRevisions.reconstruct(events, { gapMs: 5_000 }),
    );

    // Newest first: [attrs+date edit, body edit, initial creation]
    expect(revisions).toHaveLength(3);

    const [latest, middle, initial] = revisions;
    expect(initial!.before).toBeNull();
    expect(initial!.after.doc.textContent).toBe("First version");

    expect(middle!.before?.doc.textContent).toBe("First version");
    expect(middle!.after.doc.textContent).toBe("Second version");

    expect(latest!.before?.doc.textContent).toBe("Second version");
    expect(latest!.after.date).toBe("2026-11-28");
    expect(latest!.after.attrs.props.map((prop) => prop.propId)).toEqual([
      propId,
      BuiltinAttrs.dateId,
    ]);

    const fields = RecordDiffEngine.diffFields(latest!.before!, latest!.after);
    expect(fields.map((field) => field.key)).toEqual(["date", `prop:${propId}`]);
  });
});
