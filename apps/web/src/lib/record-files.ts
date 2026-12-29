import type * as Model from "@manotes/model";
import * as Api from "@manotes/api";
import { DB } from "@manotes/shared/db.service";
import { Data, Effect, Option } from "effect";
import { FileContent } from "./file-content";
import { OPFS } from "./opfs.service";

export class MissingFile extends Data.TaggedError("RecordFiles.MissingFile")<{
  readonly recordId: Model.RecordId;
}> {
  override get message() {
    return "A file is missing on this device.";
  }
}

export class InvalidFileSize extends Data.TaggedError("RecordFiles.InvalidFileSize")<{
  readonly size: number;
}> {
  override get message() {
    return "Choose a non-empty file up to 50 MB.";
  }
}

export const save = Effect.fn("RecordFiles.save")(function* (input: {
  readonly recordId: Model.RecordId;
  readonly file: Blob;
}) {
  const file = input.file;

  if (!file.size || file.size > Api.maxFileSize) {
    return yield* new InvalidFileSize({ size: file.size });
  }

  yield* write(input.recordId, file);
});

export const restore = Effect.fn("RecordFiles.restore")(function* (
  recordId: Model.RecordId,
  bytes: Uint8Array,
) {
  yield* write(recordId, new Blob([new Uint8Array(bytes)]));
});

const write = Effect.fnUntraced(function* (recordId: Model.RecordId, file: Blob) {
  const path = yield* filePath(recordId);
  const existing = yield* local(path);

  if (Option.isSome(existing)) return;

  // OPFS keeps writing after interruption. Wait for close or abort before returning.
  yield* Effect.uninterruptible(OPFS.writeFileToOpfsRoot(path, file));
});

export const cached = Effect.fn("RecordFiles.cached")(function* (recordId: Model.RecordId) {
  const path = yield* filePath(recordId);

  return yield* local(path);
});

export const read = Effect.fn("RecordFiles.read")(function* (recordId: Model.RecordId) {
  const file = yield* cached(recordId);

  return yield* Effect.fromOption(file, () => new MissingFile({ recordId }));
});

export const readBytes = Effect.fn("RecordFiles.readBytes")(function* (recordId: Model.RecordId) {
  const file = yield* read(recordId);
  const bytes = yield* Effect.tryPromise(() => file.arrayBuffer());

  return new Uint8Array(bytes);
});

export const readForBackup = Effect.fn("RecordFiles.readForBackup")((recordId: Model.RecordId) => {
  return readBytes(recordId).pipe(
    Effect.catchTag("RecordFiles.MissingFile", () => Effect.succeed(FileContent.missing)),
  );
});

export const removeGraph = Effect.fn("RecordFiles.removeGraph")((localGraphId: string) => {
  return OPFS.removeEntryFromOpfsRoot(directory(localGraphId), { recursive: true }).pipe(
    Effect.catchTag("NotFoundError", () => Effect.void),
  );
});

function directory(localGraphId: string) {
  return `record-files/${encodeURIComponent(localGraphId)}`;
}

const filePath = Effect.fn("RecordFiles.filePath")(function* (recordId: Model.RecordId) {
  const config = yield* DB.Config;

  return `${directory(config.localGraphId)}/file-${encodeURIComponent(recordId)}`;
});

// A failed first write may leave an empty handle. Only closed, non-empty files count.
const local = Effect.fn("RecordFiles.local")((path: string) => {
  return OPFS.readFileFromOpfsRoot(path).pipe(
    Effect.map(Option.liftPredicate((file: Blob) => file.size > 0)),
    Effect.catchTag("NotFoundError", () => Effect.succeedNone),
  );
});

export * as RecordFiles from "./record-files";
