import { DateTime, Effect, Schema } from "effect";
import { GraphBackupSchema } from "@manotes/shared/graph-backup/schema";
import { GraphBackupDune } from "./dune";
import { GraphBackupSand } from "./sand";

const decodeFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Union([GraphBackupSand.Bundle, GraphBackupDune.Bundle])),
);

export const readBackupFile = Effect.fn("GraphBackupFile.readBackupFile")(function* (file: File) {
  const text = yield* Effect.tryPromise(() => file.text());

  const backup = yield* decodeFile(text);

  if (backup.version === 1) return yield* GraphBackupSand.convert(backup);

  return yield* GraphBackupDune.convert(backup);
});

export const downloadBackupFile = Effect.fn("GraphBackupFile.downloadBackupFile")(function* (
  backup: GraphBackupSchema.Bundle,
) {
  const encoded = yield* GraphBackupSchema.encodeFile(backup);
  const graphName = sanitizeFileName(backup.sourceGraphDisplayName);
  const exportedAt = DateTime.formatIso(backup.exportedAt).replaceAll(":", "-");

  yield* Effect.sync(() => {
    const blob = new Blob([encoded], {
      type: "application/json",
    });

    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");

    anchor.href = url;
    anchor.download = `${graphName}-${exportedAt}.manotes-events.json`;
    anchor.click();

    URL.revokeObjectURL(url);
  });
});

function sanitizeFileName(input: string) {
  const sanitized = input.trim().replace(/[^a-zA-Z0-9-_]+/g, "-");

  return sanitized.length > 0 ? sanitized : "graph";
}

export * as GraphBackupFile from "./file";
