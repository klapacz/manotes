/* eslint-disable anti-slop-effect/no-manual-tagged-construction -- Wire fixtures include intentionally invalid operations. */
import { describe, expect, it } from "vite-plus/test";
import { Effect } from "effect";
import { GraphBackupSchema } from "@manotes/shared/graph-backup/schema";
import { GraphBackupFile } from "./file";

describe("graph backup files", () => {
  const root = {
    _tag: "edit",
    id: "a",
    branchId: "main",
    parentIds: [],
    createdAt: "2026-04-01T10:00:00.000Z",
    recordId: "garden",
    payload: "AAA=",
  };

  const read = (ops: readonly unknown[], files: readonly unknown[] = []) => {
    const file = new File(
      [
        JSON.stringify({
          version: 3,
          files,
          sourceGraphDisplayName: "Work",
          exportedAt: "2026-04-01T12:00:00.000Z",
          ops,
        }),
      ],
      "work.manotes.json",
    );

    return Effect.runPromise(GraphBackupFile.readBackupFile(file));
  };

  it("restores untagged Dust v2 events as edits on main", async () => {
    const event = { id: "a", recordId: "garden", createdAt: root.createdAt, payload: "AAA=" };

    const file = new File(
      [
        JSON.stringify({
          version: 2,
          sourceGraphDisplayName: "Work",
          exportedAt: root.createdAt,
          events: [event],
        }),
      ],
      "work.manotes-events.json",
    );

    const backup = await Effect.runPromise(GraphBackupFile.readBackupFile(file));
    const encoded = await Effect.runPromise(GraphBackupSchema.encodeBundle(backup));
    expect(encoded).toMatchObject({ version: 3, files: [], ops: [root] });
  });

  it("reads a Dust backup with an unmerged branch", async () => {
    const draft = { ...root, id: "b", branchId: "client:alpha", parentIds: ["a"] };

    const merge = {
      ...root,
      _tag: "merge",
      id: "c",
      parentIds: ["a", "b"],
      recordId: null,
      payload: null,
    };

    const pending = { ...draft, id: "d", parentIds: ["c"] };
    const ops = [root, draft, merge, pending];
    const backup = await read(ops);
    const encoded = await Effect.runPromise(GraphBackupSchema.encodeBundle(backup));
    expect(encoded).toMatchObject({ version: 3, files: [], ops });
  });

  it("reads files independently of upload operations", async () => {
    const upload = { ...root, _tag: "upload", branchId: "client:a" };
    const file = { recordId: root.recordId, bytes: "" };

    expect((await read([upload])).files).toEqual([]);
    expect((await read([root], [file])).files).toEqual([
      { recordId: root.recordId, bytes: new Uint8Array() },
    ]);
  });

  it("rejects a corrupt draft update in the shared backup decoder", async () => {
    const draft = { ...root, id: "b", branchId: "client:a", parentIds: ["a"], payload: "/w==" };

    const file = JSON.stringify({
      version: 3,
      files: [],
      sourceGraphDisplayName: "Work",
      exportedAt: root.createdAt,
      ops: [root, draft],
    });

    await expect(Effect.runPromise(GraphBackupSchema.decodeFile(file))).rejects.toThrow(
      "Invalid Yjs update",
    );
  });

  it.each([
    ["a duplicate ID", [root, root]],
    ["an unknown parent", [{ ...root, parentIds: ["missing"] }]],
    ["a forward reference", [{ ...root, id: "b", parentIds: ["a"] }, root]],
    ["a self reference", [{ ...root, parentIds: ["a"] }]],
    ["a repeated parent", [root, { ...root, id: "b", parentIds: ["a", "a"] }]],
    ["a reserved record ID", [{ ...root, recordId: "builtin:date" }]],
    ["a merge carrying an edit", [{ ...root, _tag: "merge" }]],
  ] as const)("rejects %s before creating the graph", async (_, ops) => {
    await expect(read(ops)).rejects.toThrow();
  });

  it.each([1, 2, 4])("keeps version %i out of the current bundle decoder", async (version) => {
    await expect(
      Effect.runPromise(
        GraphBackupSchema.decodeBundle({
          version,
          files: [],
          exportedAt: "2026-04-01T12:00:00.000Z",
          sourceGraphDisplayName: "Work",
          ops: [],
        }),
      ),
    ).rejects.toThrow();
  });

  it("falls back to the filename stem when backup metadata has no name", async () => {
    const backup = await Effect.runPromise(
      GraphBackupSchema.decodeBundle({
        version: 3,
        files: [],
        exportedAt: "2026-04-01T12:00:00.000Z",
        sourceGraphDisplayName: "   ",
        ops: [],
      }),
    );

    expect(
      GraphBackupFile.getSuggestedGraphName({
        backup,
        fileName: "work-backup.manotes.json",
      }),
    ).toBe("work-backup.manotes");
  });
});
