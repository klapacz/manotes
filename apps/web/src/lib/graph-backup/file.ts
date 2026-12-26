import { DateTime, Effect, Match, Schema } from "effect";
import { GraphBackup } from "@manotes/shared/graph-backup/service";
import { GraphBackupSchema } from "@manotes/shared/graph-backup/schema";
import { GraphBackupDune } from "./dune";
import { GraphBackupSand } from "./sand";

const decodeFile = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Union([GraphBackupSand.Bundle, GraphBackupDune.Bundle, GraphBackupSchema.Bundle]),
  ),
);

export const readBackupFile = Effect.fn("GraphBackupFile.readBackupFile")(function* (file: File) {
  const text = yield* Effect.tryPromise(() => file.text());

  const backup = yield* decodeFile(text);

  if (backup.version === 3) return backup;

  const legacy = yield* Match.value(backup).pipe(
    Match.when({ version: 1 }, GraphBackupSand.convert),
    Match.when({ version: 2 }, GraphBackupDune.convert),
    Match.exhaustive,
  );

  return yield* Effect.try(() => GraphBackup.fromEvents(legacy));
});

export function getSuggestedGraphName({
  backup,
  fileName,
}: {
  backup: GraphBackupSchema.Bundle;
  fileName: string;
}) {
  const backupName = backup.sourceGraphDisplayName.trim();

  if (backupName.length > 0) return backupName;

  const stem = fileName.replace(/\.[^.]+$/, "").trim();

  return stem.length > 0 ? stem : "Imported graph";
}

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
    anchor.download = `${graphName}-${exportedAt}.manotes.json`;
    anchor.click();

    URL.revokeObjectURL(url);
  });
});

function sanitizeFileName(input: string) {
  const sanitized = input.trim().replace(/[^a-zA-Z0-9-_]+/g, "-");

  return sanitized.length > 0 ? sanitized : "graph";
}

export * as GraphBackupFile from "./file";
